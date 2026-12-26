import { AsyncLocalStorage } from 'node:async_hooks';

const LOCAL = /^(?:localhost|127(?:\.\d+){3}|\[::1\])(?::\d+)?$/i;

/**
 * Whether the message a chat's agent is working on was sent from another
 * device, such as a phone. DSH signs every device in as the same user and does
 * not record which one a message came from, but the address that device opened
 * DSH on is in the request: the app's own window always uses this computer's.
 */
export function trackDevices(ctx) {
  const sender = new AsyncLocalStorage();
  const waiting = new Set(); // ids of messages from another device
  const remote = new Set(); // chat ids
  // Agents keep running in the context of the request that woke them, so only
  // messages that a request itself brought (they have an rpcId) are looked at.
  const typed = (message) => !!message.source && 'rpcId' in message.source;
  ctx.on?.(
    'connection/request',
    ({ headers: { host } }, _res, next) =>
      sender.run(!!host && !LOCAL.test(host), next),
    { prepend: true },
  );
  // A message can wait in the queue while the agent works on an earlier one,
  // so it only counts from when the agent takes it up.
  ctx.on?.(
    'agent/inbox/inserted',
    ({ message }) => {
      if (typed(message) && sender.getStore()) waiting.add(message.id);
    },
    { global: true },
  );
  ctx.on?.(
    'agent/inbox/discarded',
    ({ message }) => void waiting.delete(message.id),
    { global: true },
  );
  ctx.on?.(
    'agent/inbox/claimed',
    ({ agent, message }) => {
      if (!typed(message)) return;
      if (waiting.delete(message.id)) remote.add(agent.id);
      else remote.delete(agent.id);
    },
    { global: true },
  );
  return { isRemote: (chat) => remote.has(chat) };
}
