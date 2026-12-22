
import * as CryptoJS from 'crypto-js';

import { getIV, getKey } from './hash';

const NULL_PARAM = "null";

export const floorDate = (date: number, timeframe: number): number => {
  const seconds = date / 1000;
  return seconds - (seconds % timeframe);
}

export const epochToDate = (epoch: number) => {
  // accept both seconds and milliseconds
  return new Date(epoch < 10000000000 ? epoch * 1000 : epoch);
}

export const getCurrentTimeString = () => convertDateToString(new Date());

export const convertDateToString = (dateTime: Date) => {
  const year = dateTime.getFullYear();
  const month = (dateTime.getMonth() + 1).toString().padStart(2, '0');
  const day = dateTime.getDate().toString().padStart(2, '0');
  const hours = dateTime.getHours().toString().padStart(2, '0');
  const minutes = dateTime.getMinutes().toString().padStart(2, '0');
  const seconds = dateTime.getSeconds().toString().padStart(2, '0');

  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

export const isEmptyParam = (param: string) => param == null || param == "" || param.toLowerCase() == NULL_PARAM;

export const delay = (ms: number) => {
  return new Promise (resolve => setTimeout(resolve, ms));
}

/**
 * Lets timers, sockets and other sessions run. Awaiting already-resolved promises only drains the
 * microtask queue, so a long async loop without real I/O would otherwise freeze the whole process.
 */
export const yieldToEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));

/**
 * Rejects when `promise` does not settle within `ms`. The underlying operation is not cancelled,
 * but the caller is no longer blocked by a request that never returns.
 */
export const withTimeout = <T>(promise: Promise<T>, ms: number, message: string): Promise<T> => {
  var timer: NodeJS.Timeout;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Runs `action` up to `retryCount` times. A failure is retried only when `shouldRetry` returns true;
 * `beforeRetry` runs between attempts (e.g. to resync server time).
 */
export const withRetry = async <T>(action: () => Promise<T>, retryCount: number, shouldRetry: (error: any) => boolean,
                                   beforeRetry: () => Promise<void> = async () => {}): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await action();
    } catch (error) {
      if (attempt >= retryCount || !shouldRetry(error))
        throw error;

      await beforeRetry();
    }
  }
}

/** Converts anything thrown (Error, string, API error object) into something JSON-serializable. */
export const toErrorPayload = (error: any) => {
  if (error instanceof Error)
    return error.message;

  return error;
}

export const cloneData = (data: any) => {
  return JSON.parse(JSON.stringify(data));
}

const getCipherOptions = () => ({
  iv: CryptoJS.enc.Utf8.parse(getIV()),
  mode: CryptoJS.mode.CBC,
  padding: CryptoJS.pad.Pkcs7,
});

export const encryptData = (value: string) => {
  return CryptoJS.AES.encrypt(value, CryptoJS.enc.Utf8.parse(getKey()), getCipherOptions()).toString();
}

export const decryptData = (value: string) => {
  return CryptoJS.AES.decrypt(value, CryptoJS.enc.Utf8.parse(getKey()), getCipherOptions()).toString(CryptoJS.enc.Utf8);
}
