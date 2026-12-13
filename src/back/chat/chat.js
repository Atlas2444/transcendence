// Live private chat (taken from the leauvray branch, plugged into our queries: database/queries).
//
// It uses the site's Socket.IO connection: the session is already checked by io.use (server.js),
// the player is in socket.data.user and in their personal room "user:<id>".
// A conversation = two players ("messages" table): no extra table.
//
// Client -> server (always with an acknowledgement { ... } or { error: code }):
//   chat:conversations ()                 -> { conversations: [{ user, lastMessage, unread, online }] }
//   chat:open          ({ userId })       -> { user, online, blocked, friends, relationship, messages, hasMore }
//                                            (marks as read; relationship: see getRelationship)
//   chat:history       ({ userId, beforeId }) -> { messages, hasMore } (older messages)
//   chat:send          ({ to, content })  -> { message } (between friends only)
//   chat:read          ({ userId })       -> { ok } (messages received from userId are read)
//   chat:unread        ()                 -> { count }
//   chat:typing        ({ to, typing })   (no reply)
//   chat:invite        ({ to, lobby })    -> { ok } invitation to play (between friends only): no
//                                            message, the friend gets it in their bell (lobby:invite)
//   chat:online        ()                 -> { users: [{ id, username, avatarUrl }] } players online
//                                            (without yourself, deleted accounts or blocks), by username
// Server -> client:
//   chat:message  message           (to both players, all their tabs)
//   chat:read     { by }            (`by` read the messages we sent them)
//   chat:typing   { from, typing }
//   chat:presence { userId, online } (to the players we have a conversation with)
//   lobby:invite  { lobby, from, isPrivate } (to the friend invited by chat:invite: notification in
//                  their bell, which takes them to the lobby)
//   chat:online:changed (no data, to everybody: a player has just arrived or left; the client
//                        asks chat:online again if it shows the list)
// Error codes: invalid_user, blocked, not_friends, empty, too_long, rate_limited, invalid, internal.
// You can only write to your friends: an old conversation with a player who is no longer a friend
// stays readable, but you can no longer answer in it (nor show them you are typing).

import * as defaultDb from '../database/queries/index.js';

export const MAX_MESSAGE_LENGTH = 500;
export const RATE_LIMIT = { count: 10, windowMs: 10_000 };

/** Personal Socket.IO room of a player (all their tabs). */
const userRoom = (userId) => `user:${userId}`;

// Lobby name of an invitation to play (same rule as room names: 3 to 20 characters)
const LOBBY_NAME = /^[A-Za-z0-9_-]{3,20}$/;

/** Positive integer id, or null. */
function asUserId(value) {
	return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Creates the private chat; returns the function that registers its events on each connection.
 * @param {import('socket.io').Server} io
 * @param {object} [db] queries used (replaced in the tests)
 * @param {{ now?: () => number }} [options]
 * @returns {(socket: import('socket.io').Socket) => void} to call on every connection
 */
export function createChat(io, db = defaultDb, { now = Date.now } = {}) {
	// Players online: id -> number of open connections (several tabs possible)
	const online = new Map();
	/** True if the player has at least one open connection. */
	const isOnline = (userId) => online.has(userId);

	// Existing, non-deleted player (a deleted account becomes "deleted_user_<id>")
	async function findUser(userId) {
		const id = asUserId(userId);
		if (id === null) return null;
		const profile = await db.getPublicProfile(id);
		if (!profile || profile.username.startsWith(db.DELETED_USERNAME_PREFIX)) return null;
		return { id: profile.id, username: profile.username, avatarUrl: profile.avatarUrl ?? null };
	}

	/** Tells the player's conversation contacts that they are now online / offline. */
	async function notifyPresence(userId, isNowOnline) {
		const contacts = await db.getPrivateContactIds(userId);
		for (const id of contacts) io.to(userRoom(id)).emit('chat:presence', { userId, online: isNowOnline });
	}

	return function onConnection(socket) {
		const me = socket.data.user.id;
		let sendTimes = [];

		const count = (online.get(me) ?? 0) + 1;
		online.set(me, count);
		if (count === 1) {
			notifyPresence(me, true).catch((err) => console.error('[chat] presence failed:', err));
			io.emit('chat:online:changed');
		}

		// Registers an event: unexpected errors -> { error: 'internal' }, without stopping the server
		const on = (event, handler) => {
			socket.on(event, async (...args) => {
				const callback = typeof args.at(-1) === 'function' ? args.pop() : () => {};
				try {
					callback(await handler(args[0] ?? {}));
				} catch (err) {
					console.error(`[chat] ${event} failed:`, err);
					callback({ error: 'internal' });
				}
			});
		};

		on('chat:conversations', async () => {
			const conversations = await db.getPrivateConversations(me);
			return {
				conversations: conversations
					.filter((c) => !c.user.username.startsWith(db.DELETED_USERNAME_PREFIX))
					.map((c) => ({ ...c, online: isOnline(c.user.id) })),
			};
		});

		on('chat:open', async ({ userId }) => {
			const user = await findUser(userId);
			if (!user || user.id === me) return { error: 'invalid_user' };
			const [{ messages, hasMore }, relationship] = await Promise.all([
				db.getPrivateConversation(me, user.id),
				db.getRelationship(me, user.id),
			]);
			const blocked = relationship === 'blocked' || relationship === 'you_blocked';
			const friends = relationship === 'friends';
			if (await db.markPrivateConversationRead(me, user.id) > 0) {
				io.to(userRoom(user.id)).emit('chat:read', { by: me });
			}
			return { user, online: isOnline(user.id), blocked, friends, relationship, messages, hasMore };
		});

		on('chat:history', async ({ userId, beforeId }) => {
			const other = asUserId(userId);
			const before = asUserId(beforeId);
			if (other === null || before === null) return { error: 'invalid' };
			return db.getPrivateConversation(me, other, before);
		});

		on('chat:send', async ({ to, content }) => {
			const text = typeof content === 'string' ? content.trim() : '';
			if (text.length === 0) return { error: 'empty' };
			if (text.length > MAX_MESSAGE_LENGTH) return { error: 'too_long' };
			const t = now();
			sendTimes = sendTimes.filter((time) => t - time < RATE_LIMIT.windowMs);
			if (sendTimes.length >= RATE_LIMIT.count) return { error: 'rate_limited' };
			sendTimes.push(t);

			const user = await findUser(to);
			if (!user || user.id === me) return { error: 'invalid_user' };
			if (await db.isBlockedBetween(me, user.id)) return { error: 'blocked' };
			if (!(await db.areFriends(me, user.id))) return { error: 'not_friends' };
			const message = await db.sendPrivateMessage(me, user.id, text);
			io.to(userRoom(me)).to(userRoom(user.id)).emit('chat:message', message);
			return { message };
		});

		// Invitation to play ("Invite to play" button of the Messages page): only a
		// notification in the friend's bell, no message in the conversation.
		// Same rate limit as the messages.
		on('chat:invite', async ({ to, lobby }) => {
			if (typeof lobby !== 'string' || !LOBBY_NAME.test(lobby)) return { error: 'invalid' };
			const t = now();
			sendTimes = sendTimes.filter((time) => t - time < RATE_LIMIT.windowMs);
			if (sendTimes.length >= RATE_LIMIT.count) return { error: 'rate_limited' };
			sendTimes.push(t);

			const user = await findUser(to);
			if (!user || user.id === me) return { error: 'invalid_user' };
			if (await db.isBlockedBetween(me, user.id)) return { error: 'blocked' };
			if (!(await db.areFriends(me, user.id))) return { error: 'not_friends' };
			io.to(userRoom(user.id)).emit('lobby:invite', {
				lobby,
				from: { id: me, username: socket.data.user.username },
				isPrivate: false,
			});
			return { ok: true };
		});

		on('chat:read', async ({ userId }) => {
			const other = asUserId(userId);
			if (other === null) return { error: 'invalid' };
			if (await db.markPrivateConversationRead(me, other) > 0) {
				io.to(userRoom(other)).emit('chat:read', { by: me });
			}
			return { ok: true };
		});

		on('chat:unread', async () => ({ count: await db.countUnreadPrivate(me) }));

		on('chat:online', async () => ({ users: await db.getVisibleUsers(me, [...online.keys()]) }));

		on('chat:typing', async ({ to, typing }) => {
			const other = asUserId(to);
			if (other === null || other === me) return;
			// Blocking deletes the friendship: "friends" is enough (no block between friends)
			if (!(await db.areFriends(me, other))) return;
			io.to(userRoom(other)).emit('chat:typing', { from: me, typing: typing === true });
		});

		socket.on('disconnect', () => {
			const left = (online.get(me) ?? 1) - 1;
			if (left > 0) {
				online.set(me, left);
				return;
			}
			online.delete(me);
			io.emit('chat:online:changed');
			notifyPresence(me, false).catch((err) => console.error('[chat] presence failed:', err));
		});
	};
}
