/**
 * x402 on AWS Edge - WAF Sync Function Handler
 *
 * A regional Lambda function (NOT Lambda@Edge) that keeps the WAF_Rule_Group
 * in sync with the Route_Config stored in SSM Parameter Store.
 *
 * This function:
 * 1. Reads Route_Config from SSM Parameter Store
 * 2. Computes a hash of the Route_Config content
 * 3. Compares hash against the last-synced hash (stored in SSM)
 * 4. If unchanged and the rule group has rules → skips WAF update, logs "no changes detected"
 * 5. Otherwise → translates Route_Config to WAF rules and updates WAF_Rule_Group
 * 6. Stores the new hash for next comparison
 *
 * Triggered by:
 * - CloudFormation custom resource, before the web ACL uses the rule group
 * - EventBridge rule matching SSM Parameter Store change events (near-instant)
 * - EventBridge schedule, as a catch-up mechanism
 *
 * Since this is a regional Lambda (not Lambda@Edge), it CAN use environment variables:
 * - STACK_NAME: CloudFormation stack name
 * - WAF_RULE_GROUP_NAME: WAF Rule Group name
 * - WAF_RULE_GROUP_ID: WAF Rule Group ID
 * - SSM_ROUTES_PATH: Full SSM parameter path for routes config
 * - SSM_HASH_PATH: Full SSM parameter path for storing the last sync hash
 *
 */

import { SSMClient, GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import {
  WAFV2Client,
  GetRuleGroupCommand,
  UpdateRuleGroupCommand,
} from '@aws-sdk/client-wafv2';
import type { WafRule, WafStatement, WafByteMatchStatement, WafRegexMatchStatement } from './types';
import { parseRouteConfig } from './route-config-validator';
import { computeHash, hasChanged } from './change-detector';
import { translateRouteConfig } from './waf-rule-translator';
import { validateWcuCapacity } from './wcu-calculator';
import {
  WafLabels,
  ActorType,
  BotSignalHeaders,
  WafScope,
  WafTextTransformation,
  WafComparisonOperator,
  LabelMatchScope,
  GuardRule,
  SsmParameterType,
  AwsErrors,
  WafEnvVars,
} from './constants';
import { Headers } from '../../runtime/shared/constants';

// ---------------------------------------------------------------------------
// AWS SDK Clients (module-level singletons for connection reuse)
// ---------------------------------------------------------------------------

let ssmClient: SSMClient = new SSMClient({});
let wafv2Client: WAFV2Client = new WAFV2Client({});

// ---------------------------------------------------------------------------
// Environment Variables
// ---------------------------------------------------------------------------

/**
 * Read environment variable with fallback. Regional Lambda supports env vars.
 */
function getEnv(name: string, fallback = ''): string {
  return process.env[name] ?? fallback;
}

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

/**
 * Read the Route_Config JSON from SSM Parameter Store.
 */
async function readRouteConfig(): Promise<string> {
  const ssmRoutesPath = getEnv(WafEnvVars.SSM_ROUTES_PATH);
  if (!ssmRoutesPath) {
    throw new Error(`${WafEnvVars.SSM_ROUTES_PATH} environment variable is not set`);
  }

  const result = await ssmClient.send(
    new GetParameterCommand({ Name: ssmRoutesPath }),
  );

  const value = result.Parameter?.Value;
  if (!value) {
    throw new Error(`SSM parameter ${ssmRoutesPath} has no value`);
  }

  return value;
}

/**
 * Read the last-synced hash from SSM Parameter Store.
 * Returns empty string if the parameter does not exist yet (first sync).
 */
async function readLastHash(): Promise<string> {
  const ssmHashPath = getEnv(WafEnvVars.SSM_HASH_PATH);
  if (!ssmHashPath) {
    throw new Error(`${WafEnvVars.SSM_HASH_PATH} environment variable is not set`);
  }

  try {
    const result = await ssmClient.send(
      new GetParameterCommand({ Name: ssmHashPath }),
    );
    return result.Parameter?.Value ?? '';
  } catch (error: unknown) {
    // Parameter may not exist on first run — treat as empty hash
    if (
      error instanceof Error &&
      error.name === AwsErrors.PARAMETER_NOT_FOUND
    ) {
      return '';
    }
    throw error;
  }
}

/**
 * Store the new hash in SSM Parameter Store for next comparison.
 */
async function storeHash(hash: string): Promise<void> {
  const ssmHashPath = getEnv(WafEnvVars.SSM_HASH_PATH);
  if (!ssmHashPath) {
    throw new Error(`${WafEnvVars.SSM_HASH_PATH} environment variable is not set`);
  }

  await ssmClient.send(
    new PutParameterCommand({
      Name: ssmHashPath,
      Value: hash,
      Type: SsmParameterType.STRING,
      Overwrite: true,
    }),
  );
}

/**
 * Translate a WafByteMatchStatement to the AWS WAFv2 API format.
 */
function toAwsByteMatchStatement(stmt: WafByteMatchStatement): Record<string, unknown> {
  return {
    ByteMatchStatement: {
      FieldToMatch: { UriPath: {} },
      PositionalConstraint: stmt.positionalConstraint,
      SearchString: stmt.searchString,
      TextTransformations: stmt.textTransformations.map((t) => ({
        Priority: t.priority,
        Type: t.type,
      })),
    },
  };
}

/**
 * Translate a WafRegexMatchStatement to the AWS WAFv2 API format.
 */
function toAwsRegexMatchStatement(stmt: WafRegexMatchStatement): Record<string, unknown> {
  return {
    RegexMatchStatement: {
      FieldToMatch: { UriPath: {} },
      RegexString: stmt.regexString,
      TextTransformations: stmt.textTransformations.map((t) => ({
        Priority: t.priority,
        Type: t.type,
      })),
    },
  };
}

/**
 * Translate a WafStatement (our internal format) to the AWS WAFv2 API format.
 */
function toAwsStatement(statement: WafStatement): Record<string, unknown> {
  // AND statement — combine multiple sub-statements
  if (statement.andStatement) {
    return {
      AndStatement: {
        Statements: statement.andStatement.statements.map(toAwsStatement),
      },
    };
  }

  // OR statement — at least one sub-statement must match
  if (statement.orStatement) {
    return {
      OrStatement: {
        Statements: statement.orStatement.statements.map(toAwsStatement),
      },
    };
  }

  // NOT statement — scope-down exclusion for already-matched requests
  if (statement.notStatement) {
    return {
      NotStatement: {
        Statement: toAwsStatement(statement.notStatement.statement),
      },
    };
  }

  // Label match statements
  if (statement.labelMatchStatements && statement.labelMatchStatements.length > 0) {
    // Single label match — return directly
    if (statement.labelMatchStatements.length === 1) {
      return {
        LabelMatchStatement: {
          Scope: statement.labelMatchStatements[0].scope,
          Key: statement.labelMatchStatements[0].key,
        },
      };
    }

    // Multiple label matches — wrap in AND
    return {
      AndStatement: {
        Statements: statement.labelMatchStatements.map((lm) => ({
          LabelMatchStatement: {
            Scope: lm.scope,
            Key: lm.key,
          },
        })),
      },
    };
  }

  // Regex match statement (URI path match for single-segment wildcards)
  if (statement.regexMatchStatement) {
    return toAwsRegexMatchStatement(statement.regexMatchStatement);
  }

  // Byte match statement (URI path match)
  if (statement.byteMatchStatement) {
    return toAwsByteMatchStatement(statement.byteMatchStatement);
  }

  // Fallback — should not happen with valid rules
  throw new Error('Invalid WafStatement: no recognized statement type');
}

/**
 * The custom header name injected by WAF for price-based routing.
 * Used by the guard rule to detect spoofed headers.
 */
/**
 * Headers that are internal to the WAF → Lambda@Edge pipeline.
 * The guard rule blocks any request arriving with these pre-existing headers
 * to prevent clients from spoofing internal signals.
 */
const GUARDED_HEADERS = [
  Headers.ROUTE_ACTION,
  Headers.WAF_ROUTE_ACTION,
  BotSignalHeaders.ACTOR_TYPE,
  Headers.WAF_ACTOR_TYPE,
  BotSignalHeaders.BOT_CATEGORY,
  Headers.WAF_BOT_CATEGORY,
  BotSignalHeaders.BOT_ORGANIZATION,
  Headers.WAF_BOT_ORGANIZATION,
  BotSignalHeaders.BOT_NAME,
  Headers.WAF_BOT_NAME,
];

/**
 * Build a guard rule that blocks any request arriving with pre-existing
 * internal headers. These headers are set only by WAF via Count action
 * InsertHeaders. If a client sends them, they're trying to spoof signals.
 *
 * Uses SizeConstraintStatement with GE 0: if the header value has size >= 0,
 * the header exists and the request is blocked. WAF treats a missing
 * header as not matching the size constraint, so only requests that
 * actually carry the header will be blocked.
 *
 * This rule gets priority 0 so it evaluates before all route rules.
 */
function buildGuardRule(): Record<string, unknown> {
  const makeSizeCheck = (headerName: string) => ({
    SizeConstraintStatement: {
      FieldToMatch: {
        SingleHeader: { Name: headerName },
      },
      ComparisonOperator: WafComparisonOperator.GE,
      Size: 0,
      TextTransformations: [{ Priority: 0, Type: WafTextTransformation.NONE }],
    },
  });

  return {
    Name: GuardRule.NAME,
    Priority: 0,
    Statement: {
      OrStatement: {
        Statements: GUARDED_HEADERS.map(makeSizeCheck),
      },
    },
    Action: { Block: {} },
    VisibilityConfig: {
      SampledRequestsEnabled: true,
      CloudWatchMetricsEnabled: true,
      MetricName: GuardRule.NAME,
    },
  };
}

// ---------------------------------------------------------------------------
// Bot Signal Forwarding Rules
// ---------------------------------------------------------------------------

/**
 * Build WAF rules that forward Bot Control labels to the origin as custom
 * headers. These rules use Count action with InsertHeaders so they don't
 * terminate evaluation and the headers reach Lambda@Edge.
 *
 * Uses WAF dynamic labels (`${namespace:}` interpolation) to forward all
 * values in each Bot Control namespace with a single rule per namespace,
 * instead of one rule per individual value. This eliminates curated lists
 * and automatically captures new bots/categories/organizations as AWS
 * adds them to Bot Control.
 *
 * Six rules are generated:
 *
 * 1. `actor-type` — trust level cascade (3 rules, last match wins):
 *    - NAMESPACE match on `bot:category:` → `"unverified-bot"`
 *    - LABEL match on `bot:verified` → `"verified-bot"`
 *    - LABEL match on `bot:web_bot_auth:verified` → `"wba-verified-bot"`
 *
 * 2. `bot-category` — dynamic label forwarding (1 rule):
 *    - NAMESPACE match on `bot:category:` → `"${bot:category:}"`
 *
 * 3. `bot-organization` — dynamic label forwarding (1 rule):
 *    - NAMESPACE match on `bot:organization:` → `"${bot:organization:}"`
 *
 * 4. `bot-name` — dynamic label forwarding (1 rule):
 *    - NAMESPACE match on `bot:name:` → `"${bot:name:}"`
 *
 * @param routeRules - The translated route rules (used to determine starting priority)
 * @returns Array of AWS WAFv2 rule objects for bot signal forwarding
 */
function buildBotSignalForwardingRules(routeRules: WafRule[]): Record<string, unknown>[] {
  // Start priorities after the last route rule
  const maxRoutePriority = routeRules.reduce((max, r) => Math.max(max, r.priority), 0);
  let priority = maxRoutePriority + 100;

  const rules: Record<string, unknown>[] = [];

  const makeCountWithHeader = (name: string, value: string) => ({
    Count: {
      CustomRequestHandling: {
        InsertHeaders: [{ Name: name, Value: value }],
      },
    },
  });

  const makeVisibility = (metricName: string) => ({
    SampledRequestsEnabled: true,
    CloudWatchMetricsEnabled: true,
    MetricName: metricName,
  });

  // --- actor-type cascade (lowest trust first, last match wins) ---

  // Rule 1: Any bot category → "unverified-bot"
  rules.push({
    Name: 'bot-signal-actor-type-unverified',
    Priority: priority++,
    Statement: {
      LabelMatchStatement: {
        Scope: LabelMatchScope.NAMESPACE,
        Key: WafLabels.CATEGORY,
      },
    },
    Action: makeCountWithHeader(BotSignalHeaders.ACTOR_TYPE, ActorType.UNVERIFIED_BOT),
    VisibilityConfig: makeVisibility('bot-signal-actor-type-unverified'),
  });

  // Rule 2: Verified bot → "verified-bot" (overwrites unverified)
  rules.push({
    Name: 'bot-signal-actor-type-verified',
    Priority: priority++,
    Statement: {
      LabelMatchStatement: {
        Scope: LabelMatchScope.LABEL,
        Key: WafLabels.VERIFIED,
      },
    },
    Action: makeCountWithHeader(BotSignalHeaders.ACTOR_TYPE, ActorType.VERIFIED_BOT),
    VisibilityConfig: makeVisibility('bot-signal-actor-type-verified'),
  });

  // Rule 3: WBA verified → "wba-verified-bot" (strongest signal, overwrites all)
  rules.push({
    Name: 'bot-signal-actor-type-wba-verified',
    Priority: priority++,
    Statement: {
      LabelMatchStatement: {
        Scope: LabelMatchScope.LABEL,
        Key: WafLabels.WBA_VERIFIED,
      },
    },
    Action: makeCountWithHeader(BotSignalHeaders.ACTOR_TYPE, ActorType.WBA_VERIFIED_BOT),
    VisibilityConfig: makeVisibility('bot-signal-actor-type-wba-verified'),
  });

  // --- dynamic label forwarding (one namespace rule per signal family) ---

  // Bot category: resolves to the matched category value (e.g., "ai", "search_engine")
  rules.push({
    Name: 'bot-signal-forward-category',
    Priority: priority++,
    Statement: {
      LabelMatchStatement: {
        Scope: LabelMatchScope.NAMESPACE,
        Key: WafLabels.CATEGORY,
      },
    },
    Action: makeCountWithHeader(BotSignalHeaders.BOT_CATEGORY, `\${${WafLabels.CATEGORY}}`),
    VisibilityConfig: makeVisibility('bot-signal-forward-category'),
  });

  // Bot organization: resolves to the matched organization value (e.g., "anthropic", "google")
  rules.push({
    Name: 'bot-signal-forward-organization',
    Priority: priority++,
    Statement: {
      LabelMatchStatement: {
        Scope: LabelMatchScope.NAMESPACE,
        Key: WafLabels.ORGANIZATION,
      },
    },
    Action: makeCountWithHeader(BotSignalHeaders.BOT_ORGANIZATION, `\${${WafLabels.ORGANIZATION}}`),
    VisibilityConfig: makeVisibility('bot-signal-forward-organization'),
  });

  // Bot name: resolves to the matched bot name value (e.g., "claudebot", "perplexitybot")
  rules.push({
    Name: 'bot-signal-forward-name',
    Priority: priority++,
    Statement: {
      LabelMatchStatement: {
        Scope: LabelMatchScope.NAMESPACE,
        Key: WafLabels.NAME,
      },
    },
    Action: makeCountWithHeader(BotSignalHeaders.BOT_NAME, `\${${WafLabels.NAME}}`),
    VisibilityConfig: makeVisibility('bot-signal-forward-name'),
  });

  return rules;
}

/**
 * Translate our internal WafRule[] to the AWS WAFv2 API Rules format.
 * Prepends a guard rule that blocks requests with a spoofed
 * x-x402-route-action header. Appends bot signal forwarding rules
 * that translate Bot Control labels into custom headers for Lambda@Edge.
 */
function toAwsRules(rules: WafRule[]): Record<string, unknown>[] {
  const guardRule = buildGuardRule();
  const botSignalRules = buildBotSignalForwardingRules(rules);

  const routeRules = rules.map((rule) => {
    const awsRule: Record<string, unknown> = {
      Name: rule.name,
      Priority: rule.priority,
      Statement: toAwsStatement(rule.statement),
      VisibilityConfig: {
        SampledRequestsEnabled: true,
        CloudWatchMetricsEnabled: true,
        MetricName: rule.name,
      },
    };

    if (rule.action === 'block') {
      awsRule.Action = { Block: {} };
    } else {
      // Price/free action — Count with InsertHeader custom request handling.
      // Count lets WAF continue evaluation, but the route-matched label
      // combined with scope-down NOT on subsequent rules ensures only the
      // first matching rule's header is effective (first-match-wins).
      awsRule.Action = {
        Count: {
          CustomRequestHandling: {
            InsertHeaders: [
              {
                Name: rule.action.insertHeader.name,
                Value: rule.action.insertHeader.value,
              },
            ],
          },
        },
      };
    }

    // Add rule labels for scope-down exclusion
    if (rule.ruleLabels && rule.ruleLabels.length > 0) {
      awsRule.RuleLabels = rule.ruleLabels.map((label) => ({ Name: label }));
    }

    return awsRule;
  });

  return [guardRule, ...routeRules, ...botSignalRules];
}

/**
 * Check whether the rule group has no rules, which means that nothing is
 * priced or blocked. The stored hash can't show this: it outlives the stack,
 * so a stack redeployed under the same name starts with a matching hash and
 * an empty rule group.
 */
async function isRuleGroupEmpty(): Promise<boolean> {
  const result = await wafv2Client.send(
    new GetRuleGroupCommand({
      Name: getEnv(WafEnvVars.WAF_RULE_GROUP_NAME),
      Scope: WafScope.CLOUDFRONT,
      Id: getEnv(WafEnvVars.WAF_RULE_GROUP_ID),
    }),
  );
  return !result.RuleGroup?.Rules?.length;
}

/**
 * Update the WAF Rule Group with the new set of rules.
 * Uses optimistic locking via LockToken from GetRuleGroup.
 */
async function updateWafRuleGroup(rules: WafRule[]): Promise<void> {
  const ruleGroupName = getEnv(WafEnvVars.WAF_RULE_GROUP_NAME);
  const ruleGroupId = getEnv(WafEnvVars.WAF_RULE_GROUP_ID);

  if (!ruleGroupName || !ruleGroupId) {
    throw new Error(
      'WAF_RULE_GROUP_NAME and WAF_RULE_GROUP_ID environment variables are required',
    );
  }

  // Get the current rule group to obtain the LockToken
  const getRuleGroupResult = await wafv2Client.send(
    new GetRuleGroupCommand({
      Name: ruleGroupName,
      Scope: WafScope.CLOUDFRONT,
      Id: ruleGroupId,
    }),
  );

  const lockToken = getRuleGroupResult.LockToken;
  if (!lockToken) {
    throw new Error('Failed to obtain LockToken from WAF Rule Group');
  }

  // Translate internal rules to AWS WAFv2 API format
  const awsRules = toAwsRules(rules);

  // Update the rule group with the new rules
  await wafv2Client.send(
    new UpdateRuleGroupCommand({
      Name: ruleGroupName,
      Scope: WafScope.CLOUDFRONT,
      Id: ruleGroupId,
      LockToken: lockToken,
      Rules: awsRules as unknown as UpdateRuleGroupCommand['input']['Rules'],
      VisibilityConfig: {
        SampledRequestsEnabled: true,
        CloudWatchMetricsEnabled: true,
        MetricName: `${ruleGroupName}-metrics`,
      },
    }),
  );
}

// ---------------------------------------------------------------------------
// Event Type Definitions
// ---------------------------------------------------------------------------

/**
 * EventBridge event shape for SSM Parameter Store change events
 * and scheduled events.
 */
interface EventBridgeEvent {
  'detail-type'?: string;
  source?: string;
  detail?: Record<string, unknown>;
  [key: string]: unknown;
}

/** CloudFormation custom resource request. */
interface CloudFormationEvent {
  RequestType: 'Create' | 'Update' | 'Delete';
  ResponseURL: string;
  StackId: string;
  RequestId: string;
  LogicalResourceId: string;
}

// ---------------------------------------------------------------------------
// CloudFormation Custom Resource
// ---------------------------------------------------------------------------

const MAX_ATTEMPTS = 5;
let retryDelayMs = 5000;

/** New IAM permissions can take a few seconds to apply, and syncs can overlap. */
function isRetryable(error: unknown): boolean {
  return error instanceof Error &&
    (AwsErrors.ACCESS_DENIED.includes(error.name) || error.name === AwsErrors.WAF_OPTIMISTIC_LOCK);
}

async function syncWithRetry(): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await syncRules();
    } catch (error) {
      if (attempt === MAX_ATTEMPTS || !isRetryable(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
}

/**
 * Sync during a deployment. The web ACL depends on this resource, so a failed
 * sync fails the deployment instead of publishing content without pricing.
 */
async function handleCloudFormationEvent(event: CloudFormationEvent): Promise<void> {
  let status = 'SUCCESS';
  let reason = '';
  try {
    if (event.RequestType !== 'Delete') {
      await syncWithRetry();
    }
  } catch (error) {
    status = 'FAILED';
    reason = `WAF sync failed: ${error instanceof Error ? error.message : String(error)}`;
  }

  const response = await fetch(event.ResponseURL, {
    method: 'PUT',
    headers: { 'content-type': '' }, // the presigned URL is signed without one
    body: JSON.stringify({
      Status: status,
      Reason: reason,
      PhysicalResourceId: `${getEnv(WafEnvVars.WAF_RULE_GROUP_NAME)}-initial-sync`,
      StackId: event.StackId,
      RequestId: event.RequestId,
      LogicalResourceId: event.LogicalResourceId,
    }),
  });
  if (!response.ok) {
    throw new Error(`CloudFormation response failed with HTTP ${response.status}`);
  }
}

// ---------------------------------------------------------------------------
// Public API — Handler
// ---------------------------------------------------------------------------

/**
 * WAF Sync Function entry point.
 *
 * @param event - EventBridge event (SSM change or scheduled), or a
 *   CloudFormation custom resource request
 *
 */
export const handler = async (
  event: EventBridgeEvent | CloudFormationEvent,
): Promise<void> => {
  const isCloudFormation = 'ResponseURL' in event && 'RequestType' in event;
  console.log(JSON.stringify({
    message: 'WAF sync triggered',
    detailType: isCloudFormation
      ? `CloudFormation ${event.RequestType}`
      : (event as EventBridgeEvent)['detail-type'] ?? 'Unknown',
    source: isCloudFormation
      ? 'aws.cloudformation'
      : (event as EventBridgeEvent).source ?? 'unknown',
  }));

  if (isCloudFormation) {
    await handleCloudFormationEvent(event as CloudFormationEvent);
  } else {
    await syncRules();
  }
};

/**
 * Bring the WAF rule group in line with the Route_Config:
 * 1. Read Route_Config from SSM
 * 2. Compute hash and compare against stored hash
 * 3. If changed, or the rule group is empty → translate to WAF rules and
 *    update WAF_Rule_Group
 * 4. Store new hash
 */
async function syncRules(): Promise<void> {
  // Step 1: Read Route_Config from SSM Parameter Store
  let routeConfigJson: string;
  try {
    routeConfigJson = await readRouteConfig();
  } catch (error) {
    console.error(JSON.stringify({
      message: 'Failed to read Route_Config from SSM',
      error: error instanceof Error ? error.message : String(error),
    }));
    throw error;
  }

  // Step 2: Parse and validate Route_Config
  const parseResult = parseRouteConfig(routeConfigJson);
  if (!parseResult.success) {
    console.error(JSON.stringify({
      message: 'Invalid Route_Config JSON',
      error: parseResult.error,
    }));
    throw new Error(`Invalid Route_Config: ${parseResult.error}`);
  }

  const routeConfig = parseResult.config;

  // Step 3: Compute hash and compare against stored hash
  const currentHash = computeHash(routeConfig);

  let lastHash: string;
  try {
    lastHash = await readLastHash();
  } catch (error) {
    console.error(JSON.stringify({
      message: 'Failed to read last hash from SSM',
      error: error instanceof Error ? error.message : String(error),
    }));
    throw error;
  }

  // Step 4: Skip if the config is unchanged and its rules are in place
  if (!hasChanged(currentHash, lastHash) && !(await isRuleGroupEmpty())) {
    console.log(JSON.stringify({
      message: 'No changes detected',
      hash: currentHash,
    }));
    return;
  }

  console.log(JSON.stringify({
    message: 'Changes detected, updating WAF rules',
    previousHash: lastHash,
    currentHash,
  }));

  // Step 5: Translate Route_Config to WAF rules
  const wafRules = translateRouteConfig(routeConfig);

  // Step 5b: Validate WCU capacity
  const wcuResult = validateWcuCapacity(wafRules);
  console.log(JSON.stringify({
    message: 'Translated Route_Config to WAF rules',
    ruleCount: wafRules.length,
    routeRulesWcu: wcuResult.routeRulesWcu,
    fixedOverheadWcu: wcuResult.fixedOverheadWcu,
    totalWcu: wcuResult.totalWcu,
    capacity: wcuResult.capacity,
  }));

  if (!wcuResult.valid) {
    const errorMsg = `WCU capacity exceeded: ${wcuResult.totalWcu} WCU required (${wcuResult.routeRulesWcu} route rules + ${wcuResult.fixedOverheadWcu} fixed overhead) but rule group capacity is ${wcuResult.capacity} WCU`;
    console.error(JSON.stringify({
      message: 'WCU capacity validation failed',
      totalWcu: wcuResult.totalWcu,
      routeRulesWcu: wcuResult.routeRulesWcu,
      fixedOverheadWcu: wcuResult.fixedOverheadWcu,
      capacity: wcuResult.capacity,
    }));
    throw new Error(errorMsg);
  }

  // Step 6: Update WAF Rule Group
  try {
    await updateWafRuleGroup(wafRules);
  } catch (error) {
    console.error(JSON.stringify({
      message: 'Failed to update WAF Rule Group',
      error: error instanceof Error ? error.message : String(error),
    }));
    throw error;
  }

  console.log(JSON.stringify({
    message: 'WAF Rule Group updated successfully',
    ruleCount: wafRules.length,
  }));

  // Step 7: Store new hash for next comparison
  try {
    await storeHash(currentHash);
  } catch (error) {
    // Log but don't throw — the WAF update succeeded, and the next
    // invocation will detect the change again and skip the update
    console.warn(JSON.stringify({
      message: 'Failed to store new hash in SSM (WAF update succeeded)',
      error: error instanceof Error ? error.message : String(error),
      hash: currentHash,
    }));
  }

  console.log(JSON.stringify({
    message: 'WAF sync completed successfully',
    hash: currentHash,
    ruleCount: wafRules.length,
  }));
}

// ---------------------------------------------------------------------------
// Test Helpers (exported for testing purposes only)
// ---------------------------------------------------------------------------

/**
 * Override the SSM client. Used in tests to inject mocks.
 */
export function _setSsmClient(client: SSMClient): void {
  ssmClient = client;
}

/**
 * Override the WAFv2 client. Used in tests to inject mocks.
 */
export function _setWafv2Client(client: WAFV2Client): void {
  wafv2Client = client;
}

/** Override the delay between retries. Used in tests to avoid waiting. */
export function _setRetryDelayMs(ms: number): void {
  retryDelayMs = ms;
}

/**
 * Exported for testing: translate internal WafRule[] to AWS WAFv2 API format.
 */
export { toAwsRules, toAwsStatement };
