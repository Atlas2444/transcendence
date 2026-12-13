// Tests of the chat (chat/chat.js), without a database: the queries are replaced by a small in-memory database.
// Run with: npm run test:chat

import test from 'node:test';
import assert from 'node:assert/strict';
import { createChat, MAX_MESSAGE_LENGTH, RATE_LIMIT } from '../chat.js';

const USERS = {
	1: { id: 1, username: 'alice', avatarUrl: null },
	2: { id: 2, username: 'bob', avatarUrl: null },
	3: { id: 3, username: 'chloe', avatarUrl: null },
	4: { id: 4, username: 'deleted_user_4', avatarUrl: null },
	5: { id: 5, username: 'dave', avatarUrl: null }, // friend of nobody
};

/** Small in-memory database with the queries used by the chat. */
function fakeDb() {
	const messages = [];
	const blocks = [];
	// Friends: alice, bob and chloe are friends with each other (dave is nobody's friend)
	const friends = [[1, 2], [1, 3], [2, 3]];
	/** Messages exchanged between a and b, in either direction. */
	const between = (a, b) => messages.filter((m) =>
		(m.senderId === a && m.receiverId === b) || (m.senderId === b && m.receiverId === a));
	return {
		messages,
		blocks,
		friends,
		DELETED_USERNAME_PREFIX: 'deleted_user_',
		getPublicProfile: async (id) => USERS[id] ?? null,
		getRelationship: async (a, b) => {
			if (blocks.some(([x, y]) => x === a && y === b)) return 'you_blocked';
			if (blocks.some(([x, y]) => x === b && y === a)) return 'blocked';
			return friends.some(([x, y]) => (x === a && y === b) || (x === b && y === a)) ? 'friends' : 'none';
		},
		areFriends: async (a, b) => friends.some(([x, y]) => (x === a && y === b) || (x === b && y === a)),
		isBlockedBetween: async (a, b) => blocks.some(([x, y]) => (x === a && y === b) || (x === b && y === a)),
		sendPrivateMessage: async (senderId, receiverId, content) => {
			const m = { id: messages.length + 1, senderId, receiverId, content, createdAt: new Date(), readAt: null };
			messages.push(m);
			return m;
		},
		getPrivateConversation: async (a, b, beforeId) => ({
			messages: between(a, b).filter((m) => !beforeId || m.id < beforeId),
			hasMore: false,
		}),
		markPrivateConversationRead: async (userId, otherId) => {
			const unread = messages.filter((m) => m.senderId === otherId && m.receiverId === userId && !m.readAt);
			for (const m of unread) m.readAt = new Date();
			return unread.length;
		},
		countUnreadPrivate: async (userId) => messages.filter((m) => m.receiverId === userId && !m.readAt).length,
		getPrivateContactIds: async (userId) => [...new Set(messages
			.filter((m) => m.senderId === userId || m.receiverId === userId)
			.map((m) => (m.senderId === userId ? m.receiverId : m.senderId)))],
		getVisibleUsers: async (userId, ids) => ids
			.filter((id) => id !== userId && !USERS[id].username.startsWith('deleted_user_'))
			.filter((id) => !blocks.some(([x, y]) => (x === userId && y === id) || (x === id && y === userId)))
			.map((id) => USERS[id]),
		getPrivateConversations: async (userId) => {
			const ids = [...new Set(messages
				.filter((m) => m.senderId === userId || m.receiverId === userId)
				.map((m) => (m.senderId === userId ? m.receiverId : m.senderId)))];
			return ids.map((id) => ({
				user: USERS[id],
				lastMessage: between(userId, id).at(-1),
				unread: messages.filter((m) => m.senderId === id && m.receiverId === userId && !m.readAt).length,
			}));
		},
	};
}

// io: io.to(a).to(b).emit(event, payload) -> records { rooms, event, payload }
function fakeIo() {
	const emitted = [];
	/** Chainable to(...).emit(...) that records the rooms and the event. */
	const chain = (rooms) => ({
		to: (room) => chain([...rooms, room]),
		emit: (event, payload) => emitted.push({ rooms, event, payload }),
	});
	return { emitted, to: (room) => chain([room]), emit: (event, payload) => emitted.push({ rooms: ['*'], event, payload }) };
}

/** Fake socket of a logged-in player, with its event handlers. */
function fakeSocket(userId) {
	const handlers = new Map();
	return {
		data: { user: { id: userId, username: USERS[userId].username } },
		on: (event, handler) => handlers.set(event, handler),
		// Sends an event like the client, and waits for the acknowledgement
		send: (event, payload) => new Promise((resolve) => handlers.get(event)(payload, resolve)),
		disconnect: () => handlers.get('disconnect')(),
	};
}

/** Creates a chat with the fake database and the fake io. */
function setup({ now } = {}) {
	const db = fakeDb();
	const io = fakeIo();
	const onConnection = createChat(io, db, { now });
	/** Connects a new socket for this player. */
	const connect = (userId) => {
		const socket = fakeSocket(userId);
		onConnection(socket);
		return socket;
	};
	return { db, io, connect };
}

/** Waits until the pending promises have run. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('Chat: a message is saved and sent to both players', async () => {
	const { db, io, connect } = setup();
	const alice = connect(1);
	const res = await alice.send('chat:send', { to: 2, content: '  salut  ' });
	assert.equal(res.message.content, 'salut');
	assert.equal(db.messages.length, 1);
	const e = io.emitted.find((x) => x.event === 'chat:message');
	assert.deepEqual(e.rooms.sort(), ['user:1', 'user:2']);
	assert.equal(e.payload.senderId, 1);
});

test('Chat: empty, too long and unknown targets are refused', async () => {
	const { db, connect } = setup();
	const alice = connect(1);
	assert.deepEqual(await alice.send('chat:send', { to: 2, content: '   ' }), { error: 'empty' });
	assert.deepEqual(await alice.send('chat:send', { to: 2, content: 'x'.repeat(MAX_MESSAGE_LENGTH + 1) }), { error: 'too_long' });
	assert.deepEqual(await alice.send('chat:send', { to: 99, content: 'hey' }), { error: 'invalid_user' });
	assert.deepEqual(await alice.send('chat:send', { to: 1, content: 'moi' }), { error: 'invalid_user' });
	assert.deepEqual(await alice.send('chat:send', { to: 4, content: 'supprime' }), { error: 'invalid_user' });
	assert.deepEqual(await alice.send('chat:send', { to: '2', content: 'texte' }), { error: 'invalid_user' });
	assert.equal(db.messages.length, 0);
});

test('Chat: no message between blocked players, in both directions', async () => {
	const { db, io, connect } = setup();
	db.blocks.push([2, 1]);
	db.friends.splice(0, 1); // blocking deletes the friendship
	const alice = connect(1);
	assert.deepEqual(await alice.send('chat:send', { to: 2, content: 'hey' }), { error: 'blocked' });
	const bob = connect(2);
	assert.deepEqual(await bob.send('chat:send', { to: 1, content: 'hey' }), { error: 'blocked' });
	assert.equal(db.messages.length, 0);
	await alice.send('chat:typing', { to: 2, typing: true });
	assert.equal(io.emitted.some((e) => e.event === 'chat:typing'), false);
	const opened = await alice.send('chat:open', { userId: 2 });
	assert.equal(opened.blocked, true);
});

test('Chat: too many messages in a short time are refused', async () => {
	let t = 0;
	const { connect } = setup({ now: () => t });
	const alice = connect(1);
	for (let i = 0; i < RATE_LIMIT.count; i++) {
		assert.ok((await alice.send('chat:send', { to: 2, content: `m${i}` })).message);
	}
	assert.deepEqual(await alice.send('chat:send', { to: 2, content: 'spam' }), { error: 'rate_limited' });
	t += RATE_LIMIT.windowMs;
	assert.ok((await alice.send('chat:send', { to: 2, content: 'ok' })).message);
});

test('Chat: opening a conversation returns the history and marks it read', async () => {
	const { io, connect } = setup();
	const alice = connect(1);
	await alice.send('chat:send', { to: 2, content: 'a' });
	await alice.send('chat:send', { to: 2, content: 'b' });
	const bob = connect(2);
	assert.deepEqual(await bob.send('chat:unread'), { count: 2 });
	const res = await bob.send('chat:open', { userId: 1 });
	assert.deepEqual(res.user, USERS[1]);
	assert.equal(res.online, true);
	assert.equal(res.blocked, false);
	assert.deepEqual(res.messages.map((m) => m.content), ['a', 'b']);
	assert.deepEqual(await bob.send('chat:unread'), { count: 0 });
	const read = io.emitted.find((e) => e.event === 'chat:read');
	assert.deepEqual(read, { rooms: ['user:1'], event: 'chat:read', payload: { by: 2 } });
	assert.deepEqual(await bob.send('chat:open', { userId: 99 }), { error: 'invalid_user' });
});

test('Chat: conversation list with online status, without deleted accounts', async () => {
	const { db, connect } = setup();
	const alice = connect(1);
	await alice.send('chat:send', { to: 2, content: 'a' });
	await alice.send('chat:send', { to: 3, content: 'b' });
	db.messages.push({ id: 99, senderId: 4, receiverId: 1, content: 'x', createdAt: new Date(), readAt: null });
	connect(2);
	const { conversations } = await alice.send('chat:conversations');
	assert.deepEqual(conversations.map((c) => [c.user.username, c.online]), [['bob', true], ['chloe', false]]);
});

test('Chat: typing is relayed to the other player only', async () => {
	const { io, connect } = setup();
	const alice = connect(1);
	await alice.send('chat:typing', { to: 2, typing: true });
	assert.deepEqual(io.emitted.find((e) => e.event === 'chat:typing'),
		{ rooms: ['user:2'], event: 'chat:typing', payload: { from: 1, typing: true } });
});

test('Chat: presence is sent to contacts on first connection and last disconnection', async () => {
	const { io, connect } = setup();
	const alice = connect(1);
	await alice.send('chat:send', { to: 2, content: 'a' });
	io.emitted.length = 0;
	const tab1 = connect(2);
	await flush();
	assert.deepEqual(io.emitted.filter((e) => e.event === 'chat:presence'),
		[{ rooms: ['user:1'], event: 'chat:presence', payload: { userId: 2, online: true } }]);
	const tab2 = connect(2);
	tab1.disconnect();
	await flush();
	assert.equal(io.emitted.filter((e) => e.event === 'chat:presence').length, 1); // one tab still open
	tab2.disconnect();
	await flush();
	assert.deepEqual(io.emitted.filter((e) => e.event === 'chat:presence').at(-1).payload, { userId: 2, online: false });
});

test('Chat: a database error answers "internal" without throwing', async () => {
	const { db, connect } = setup();
	db.countUnreadPrivate = async () => { throw new Error('db down'); };
	const alice = connect(1);
	const original = console.error;
	console.error = () => {};
	try {
		assert.deepEqual(await alice.send('chat:unread'), { error: 'internal' });
	} finally {
		console.error = original;
	}
});

test('Chat: list of connected players (without me nor blocked players), updated on arrival and departure', async () => {
	const { db, io, connect } = setup();
	db.blocks.push([3, 1]); // chloe blocked alice
	const alice = connect(1);
	assert.deepEqual(await alice.send('chat:online'), { users: [] });
	const bob = connect(2);
	connect(3);
	/** Number of chat:online:changed events sent so far. */
	const changed = () => io.emitted.filter((e) => e.event === 'chat:online:changed').length;
	assert.equal(changed(), 3);
	assert.deepEqual((await alice.send('chat:online')).users.map((u) => u.username), ['bob']);
	const bob2 = connect(2); // second tab: no new announcement
	assert.equal(changed(), 3);
	bob2.disconnect();
	assert.equal(changed(), 3);
	bob.disconnect();
	assert.equal(changed(), 4);
	assert.deepEqual(await alice.send('chat:online'), { users: [] });
	await flush();
});

test('Chat: messages only between friends (old conversation readable, no reply, no typing)', async () => {
	const { db, io, connect } = setup();
	const alice = connect(1);
	assert.deepEqual(await alice.send('chat:send', { to: 5, content: 'salut dave' }), { error: 'not_friends' });
	assert.equal(db.messages.length, 0);
	await alice.send('chat:typing', { to: 5, typing: true });
	assert.equal(io.emitted.some((e) => e.event === 'chat:typing'), false);
	assert.ok((await alice.send('chat:send', { to: 2, content: 'salut bob' })).message);
	assert.equal((await alice.send('chat:open', { userId: 2 })).friends, true);
	assert.equal((await alice.send('chat:open', { userId: 5 })).relationship, 'none');
	// bob is no longer a friend: the conversation stays readable but cannot be answered
	db.friends.splice(0, 1);
	const opened = await alice.send('chat:open', { userId: 2 });
	assert.equal(opened.friends, false);
	assert.equal(opened.messages.length, 1);
	assert.deepEqual(await alice.send('chat:send', { to: 2, content: 'encore' }), { error: 'not_friends' });
});

test('Chat: a game invitation sends only a lobby:invite notification to the friend (no message)', async () => {
	const { db, io, connect } = setup();
	const alice = connect(1);
	assert.deepEqual(await alice.send('chat:invite', { to: 2, lobby: 'inv-abc123' }), { ok: true });
	const e = io.emitted.find((x) => x.event === 'lobby:invite');
	assert.deepEqual(e.rooms, ['user:2']);
	assert.deepEqual(e.payload, { lobby: 'inv-abc123', from: { id: 1, username: 'alice' }, isPrivate: false });
	assert.equal(db.messages.length, 0);
	assert.equal(io.emitted.some((x) => x.event === 'chat:message'), false);
	// invalid lobby name, not a friend, unknown account: refused, without notification
	assert.deepEqual(await alice.send('chat:invite', { to: 2, lobby: 'a b' }), { error: 'invalid' });
	assert.deepEqual(await alice.send('chat:invite', { to: 5, lobby: 'inv-zzz999' }), { error: 'not_friends' });
	assert.deepEqual(await alice.send('chat:invite', { to: 99, lobby: 'inv-zzz999' }), { error: 'invalid_user' });
	assert.equal(io.emitted.filter((x) => x.event === 'lobby:invite').length, 1);
});
