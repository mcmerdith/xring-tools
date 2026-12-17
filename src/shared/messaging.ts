/**
 * Typed wrapper around chrome.runtime.sendMessage for the extension's own messages.
 */
import type { Message } from "./types.ts";

/**
 * Send a message to the service worker and wait for its reply.
 * Throws if the extension can't be reached (e.g. it was updated under an open page).
 * @typeParam R the reply type the service worker gives for this message
 */
export function send<R>(msg: Message): Promise<R> {
  return chrome.runtime.sendMessage(msg) as Promise<R>;
}

/** The message of an unknown thrown value, for logs. */
export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
