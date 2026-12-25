import {
  isExcludedLiveCommand,
  type HarnessErrorCode,
  type HarnessSession,
} from "@codexhost/harness-adapter";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  harnessCommandCatalogSchema,
  restoreHarnessCommandMentions,
  type HarnessCommandCatalog,
  type HarnessCommandDescriptor,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import { isManualCompactionInvocation } from "./external-client-command.js";

export class ExternalCommandError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly notStarted = false,
    readonly harnessErrorCode?: HarnessErrorCode,
  ) {
    super(message);
  }
}

export function isExternalCommandCandidate(text: string): boolean {
  return /^\/[^\s/]+(?:\s|$)/u.test(text.trimStart());
}

/** Inspection must not hold the Desktop request queue for a native RPC timeout. */
export async function inspectLiveCommandCatalog(
  commands: NonNullable<HarnessSession["commands"]>,
  timeoutMs = 1_000,
): Promise<HarnessCommandCatalog | null> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      commands.list(),
      new Promise<null>((resolve) => {
        timeout = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    return result?.ok ? harnessCommandCatalogSchema.parse(result.value) : null;
  } catch {
    return null;
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

/**
 * Shared by ordinary submissions and stop-then-start steering replacements.
 *
 * Returns null when the text should go to the Harness as an ordinary prompt:
 * the command is not in the Session's catalog, but that catalog is still the
 * Adapter's built-ins because the native process has not started (typically
 * a Thread's first message). The Composer may already list the workspace's
 * live commands from another Session or the workspace cache; the native
 * Harness resolves its own slash text, exactly as live commands execute.
 * Commonly excluded commands stay rejected.
 */
function matchCatalogCommand(
  catalog: HarnessCommandCatalog,
  commandText: string,
): { descriptor: HarnessCommandDescriptor; arguments?: JsonObject } | null {
  const matched = catalog.commands
    .toSorted((left, right) => right.invocation.length - left.invocation.length)
    .find((command) => {
      if (commandText === command.invocation) return true;
      return (
        command.argumentMode === "text" &&
        commandText.startsWith(command.invocation) &&
        /^\s/u.test(commandText.slice(command.invocation.length))
      );
    });
  if (!matched) return null;
  const argumentText = commandText.slice(matched.invocation.length).trimStart();
  return {
    descriptor: matched,
    ...(argumentText.length > 0 ? { arguments: { text: argumentText } } : {}),
  };
}

export async function resolveExternalCommand(
  commands: NonNullable<HarnessSession["commands"]>,
  text: string,
  options: {
    liveCatalogPending?: (catalog: HarnessCommandCatalog) => boolean;
  } = {},
): Promise<{ descriptor: HarnessCommandDescriptor; arguments?: JsonObject } | null> {
  const commandText = text.trim();
  // Built-in commands explicitly declared immutable on the Session's command
  // capability can be admitted without waiting on a live catalog scan.
  if (commands.staticCatalog) {
    const builtIn = matchCatalogCommand(commands.staticCatalog, commandText);
    if (builtIn) return builtIn;
  }
  const catalog = await commands.list();
  if (!catalog.ok)
    throw new ExternalCommandError(-32073, catalog.error.message, true, catalog.error.code);
  const matched = matchCatalogCommand(catalog.value, commandText);
  if (!matched) {
    const name = /^\/(\S+)/u.exec(commandText)?.[1] ?? "";
    if (name && !isExcludedLiveCommand(name) && options.liveCatalogPending?.(catalog.value)) {
      return null;
    }
    throw new ExternalCommandError(
      -32078,
      "External Harness does not expose the requested command",
    );
  }
  return matched;
}

export async function resolveManualCompactionCommand(
  commands: NonNullable<HarnessSession["commands"]>,
  text: string,
): Promise<{ descriptor: HarnessCommandDescriptor; arguments?: JsonObject } | null> {
  const commandText = text.trim();
  const token = /^(\/[^\s/]+)(?:\s|$)/u.exec(commandText)?.[1];
  if (!token || !isManualCompactionInvocation(token)) return null;
  if (commands.staticCatalog) {
    const builtIn = matchCatalogCommand(commands.staticCatalog, commandText);
    if (builtIn && isManualCompactionInvocation(builtIn.descriptor.invocation)) return builtIn;
  }
  const catalog = await commands.list();
  if (!catalog.ok)
    throw new ExternalCommandError(-32073, catalog.error.message, true, catalog.error.code);
  const matched = matchCatalogCommand(catalog.value, commandText);
  return matched && isManualCompactionInvocation(matched.descriptor.invocation) ? matched : null;
}

export async function admitExternalInputCommand<T>(params: {
  thread: {
    readonly id: string;
    readonly running: boolean;
    readonly activeTurnId: unknown;
    readonly admittingTurnId: unknown;
  };
  commands: NonNullable<HarnessSession["commands"]>;
  text: string;
  pendingRequests: Set<string>;
  liveCatalogPending: (catalog: HarnessCommandCatalog) => boolean;
  assertActive?: (() => void) | undefined;
  beginTurn: () => Promise<T>;
  beginCommand: (
    descriptor: HarnessCommandDescriptor,
    arguments_: JsonObject | undefined,
  ) => Promise<T>;
  isUnacceptedBusy: (error: unknown) => boolean;
  isPassthroughError: (error: unknown) => boolean;
  diagnose: (error: unknown) => void;
  pauseFailedQueue: () => Promise<void>;
}): Promise<T> {
  params.pendingRequests.add(params.thread.id);
  let busyRefusal = false;
  try {
    const command = await resolveExternalCommand(params.commands, params.text, {
      liveCatalogPending: params.liveCatalogPending,
    });
    params.assertActive?.();
    if (!command) {
      params.pendingRequests.delete(params.thread.id);
      return await params.beginTurn();
    }
    return await params.beginCommand(command.descriptor, command.arguments);
  } catch (error) {
    busyRefusal = params.isUnacceptedBusy(error);
    if (error instanceof ExternalCommandError || params.isPassthroughError(error)) throw error;
    params.diagnose(error);
    const message = error instanceof Error ? error.message : String(error);
    throw new ExternalCommandError(-32073, `External Harness command failed: ${message}`);
  } finally {
    params.pendingRequests.delete(params.thread.id);
    if (
      !busyRefusal &&
      !params.thread.running &&
      !params.thread.activeTurnId &&
      !params.thread.admittingTurnId
    )
      await params.pauseFailedQueue();
  }
}

export async function tryStartDelegatedManualCompaction(
  thread: {
    readonly id: string;
    readonly session: { readonly commands?: HarnessSession["commands"] };
  },
  text: string,
  pendingRequests: Set<string>,
  beginCommand: (
    descriptor: HarnessCommandDescriptor,
    arguments_: JsonObject | undefined,
  ) => Promise<{ gate: { resolve(): void } }>,
  onStarted: () => void,
): Promise<boolean> {
  if (!thread.session.commands) return false;
  const commandText = restoreHarnessCommandMentions(text).trim();
  const token = /^(\/[^\s/]+)(?:\s|$)/u.exec(commandText)?.[1];
  if (!token || !isManualCompactionInvocation(token)) return false;
  pendingRequests.add(thread.id);
  try {
    const command = await resolveManualCompactionCommand(thread.session.commands, commandText);
    if (!command) return false;
    const started = await beginCommand(command.descriptor, command.arguments);
    onStarted();
    started.gate.resolve();
    return true;
  } catch (error) {
    if (error instanceof ExternalCommandError) {
      if (error.code === -32070)
        throw new DelegationControlError("HARNESS_NOT_FOUND", error.message);
      if (error.code === -32072 || error.harnessErrorCode === "sessionBusy")
        throw new DelegationControlError("THREAD_BUSY", error.message);
      throw new DelegationControlError("DELEGATION_FAILED", error.message);
    }
    throw error;
  } finally {
    pendingRequests.delete(thread.id);
  }
}
