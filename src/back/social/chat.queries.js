// Private chat: reads and writes of the messages between two players ("messages" table).
//
// - one function = one operation on the database, with a name that says what it does;
// - they check neither who is logged in nor the blocks: that is the job of the backend calling them
//   (isBlockedBetween in social.queries.js).

import { prisma } from '../db.js';
import { publicUserSelect } from './selects.js';
import { DELETED_USERNAME_PREFIX } from './users.queries.js';

export const CHAT_PAGE_SIZE = 50;

// by date, then by id if two messages have the same date
const newestFirst = [{ createdAt: 'desc' }, { id: 'desc' }];

const messageSelect = {
	id: true,
	senderId: true,
	receiverId: true,
	content: true,
	createdAt: true,
	readAt: true,
};

/** Condition "private message between a and b", in either direction. */
function privateBetween(a, b) {
	return {
		OR: [
			{ senderId: a, receiverId: b },
			{ senderId: b, receiverId: a },
		],
	};
}

/**
 * Private conversation between two players, oldest to newest (50 messages at most).
 * Without beforeId: the last messages. With beforeId: those before this message.
 * @param {number} userId
 * @param {number} otherUserId
 * @param {number} [beforeId]
 * @returns {Promise<{ messages: object[], hasMore: boolean }>}
 */
export async function getPrivateConversation(userId, otherUserId, beforeId) {
	const messages = await prisma.message.findMany({
		where: {
			...privateBetween(userId, otherUserId),
			...(beforeId ? { id: { lt: beforeId } } : {}),
		},
		select: messageSelect,
		orderBy: newestFirst,
		take: CHAT_PAGE_SIZE + 1, // one more: tells whether older messages remain
	});
	const hasMore = messages.length > CHAT_PAGE_SIZE;
	return { messages: messages.slice(0, CHAT_PAGE_SIZE).reverse(), hasMore };
}

/**
 * Saves a private message. Returns the saved message.
 * @param {number} senderId
 * @param {number} receiverId
 * @param {string} content
 */
export function sendPrivateMessage(senderId, receiverId, content) {
	return prisma.message.create({
		data: { senderId, receiverId, content },
		select: messageSelect,
	});
}

/**
 * Marks as read every message received from otherUserId. Returns how many changed.
 * @param {number} userId
 * @param {number} otherUserId
 */
export async function markPrivateConversationRead(userId, otherUserId) {
	const result = await prisma.message.updateMany({
		where: { senderId: otherUserId, receiverId: userId, readAt: null },
		data: { readAt: new Date() },
	});
	return result.count;
}

/**
 * Total number of unread private messages of the user.
 * @param {number} userId
 */
export function countUnreadPrivate(userId) {
	return prisma.message.count({
		where: { receiverId: userId, readAt: null },
	});
}

/**
 * Ids of the players the user has already exchanged at least one private message with.
 * @param {number} userId
 * @returns {Promise<number[]>}
 */
export async function getPrivateContactIds(userId) {
	const [sent, received] = await Promise.all([
		prisma.message.findMany({
			where: { senderId: userId },
			select: { receiverId: true },
			distinct: ['receiverId'],
		}),
		prisma.message.findMany({
			where: { receiverId: userId },
			select: { senderId: true },
			distinct: ['senderId'],
		}),
	]);
	return [...new Set([...sent.map((m) => m.receiverId), ...received.map((m) => m.senderId)])];
}

/**
 * The user's private conversations, most recent first:
 * the other player (public form), the last message and the number of unread messages.
 * @param {number} userId
 * @returns {Promise<Array<{ user: object, lastMessage: object, unread: number }>>}
 */
export async function getPrivateConversations(userId) {
	const [groups, unreadGroups] = await Promise.all([
		prisma.message.groupBy({
			by: ['senderId', 'receiverId'],
			where: { OR: [{ senderId: userId }, { receiverId: userId }] },
			_max: { id: true },
		}),
		prisma.message.groupBy({
			by: ['senderId'],
			where: { receiverId: userId, readAt: null },
			_count: { _all: true },
		}),
	]);

	// Last message of each conversation: the highest id, in either direction
	const lastIdByContact = new Map();
	for (const g of groups) {
		const contactId = g.senderId === userId ? g.receiverId : g.senderId;
		lastIdByContact.set(contactId, Math.max(lastIdByContact.get(contactId) ?? 0, g._max.id));
	}
	if (lastIdByContact.size === 0) return [];

	const [lastMessages, users] = await Promise.all([
		prisma.message.findMany({ where: { id: { in: [...lastIdByContact.values()] } }, select: messageSelect }),
		prisma.user.findMany({ where: { id: { in: [...lastIdByContact.keys()] } }, select: publicUserSelect }),
	]);
	const messageById = new Map(lastMessages.map((m) => [m.id, m]));
	const unreadBySender = new Map(unreadGroups.map((g) => [g.senderId, g._count._all]));

	return users
		.map((user) => ({
			user,
			lastMessage: messageById.get(lastIdByContact.get(user.id)),
			unread: unreadBySender.get(user.id) ?? 0,
		}))
		.sort((a, b) => b.lastMessage.id - a.lastMessage.id);
}

/**
 * Players to show in the "online" list of userId, among ids (the connected players):
 * without themselves, deleted accounts, or players they blocked or who blocked them.
 * Sorted by username. Public form (publicUserSelect).
 * @param {number} userId
 * @param {number[]} ids
 * @returns {Promise<Array<{ id: number, username: string, avatarUrl: string | null }>>}
 */
export function getVisibleUsers(userId, ids) {
	if (ids.length === 0) return Promise.resolve([]);
	return prisma.user.findMany({
		where: {
			id: { in: ids, not: userId },
			NOT: { username: { startsWith: DELETED_USERNAME_PREFIX } },
			blocksMade: { none: { blockedId: userId } },
			blocksReceived: { none: { blockerId: userId } },
		},
		select: publicUserSelect,
		orderBy: { username: 'asc' },
	});
}
