import type { CloudFrontResultResponse } from 'aws-lambda';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import { Headers, ContentType, CacheControl, HttpStatus } from './constants';

export function toLambdaResponse(
  instructions: { status: number; headers: Record<string, string>; body?: unknown },
): CloudFrontResultResponse {
  const headers: CloudFrontResultResponse['headers'] = {};

  for (const [key, value] of Object.entries(instructions.headers)) {
    headers[key.toLowerCase()] = [{ key, value }];
  }

  let body: string;
  if (instructions.headers[Headers.PAYMENT_REQUIRED]) {
    const decoded = decodePaymentRequiredHeader(instructions.headers[Headers.PAYMENT_REQUIRED]);
    body = JSON.stringify(decoded);
    headers[Headers.CONTENT_TYPE] = [{ key: 'Content-Type', value: ContentType.JSON }];
  } else if (instructions.body !== undefined) {
    body = typeof instructions.body === 'string'
      ? instructions.body
      : JSON.stringify(instructions.body);
  } else {
    body = '';
  }

  if (!headers[Headers.CACHE_CONTROL]) {
    headers[Headers.CACHE_CONTROL] = [{ key: 'Cache-Control', value: CacheControl.NO_STORE }];
  }

  return {
    status: String(instructions.status),
    statusDescription: instructions.status === HttpStatus.PAYMENT_REQUIRED ? HttpStatus.PAYMENT_REQUIRED_DESCRIPTION : HttpStatus.ERROR_DESCRIPTION,
    headers,
    body,
  };
}

/**
 * Build the 402 that replaces the origin response when a payment was verified
 * but could not be settled. The paid content must never reach the client.
 *
 * Origin headers are dropped because they describe the withheld object (ETag,
 * Content-Encoding, ...). `Via` and `Transfer-Encoding` are kept: they are
 * read-only in origin-response events, and changing them makes CloudFront
 * return a 502.
 *
 * @param originResponse - The origin response being replaced
 * @param settlementHeaders - Settlement headers from the x402 library, if any
 */
export function createSettlementFailedResponse(
  originResponse: CloudFrontResultResponse,
  settlementHeaders: Record<string, string> = {},
): CloudFrontResultResponse {
  const response = toLambdaResponse({
    status: HttpStatus.PAYMENT_REQUIRED,
    headers: {
      ...settlementHeaders,
      'Content-Type': ContentType.JSON,
      'Cache-Control': CacheControl.NO_STORE,
    },
    body: { error: 'Settlement failed' },
  });

  for (const name of [Headers.VIA, Headers.TRANSFER_ENCODING]) {
    const value = originResponse.headers?.[name];
    if (value) {
      response.headers![name] = value;
    }
  }

  return response;
}
