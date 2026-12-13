// Social: friend requests, friendships and blocks.
//
// Only one friendship row exists per pair of players (guaranteed by the database:
// primary key + trigger), whether it is pending ("pending") or accepted ("accepted").

import { prisma } from '../db.js';
import { publicUserSelect } from './selects.js';

// A friend is shown with their last activity, for "seen 5 min ago"
const friendSelect = { ...publicUserSelect, lastSeenAt: true };

/** Condition "relationship between a and b", in either direction. */
function between(a, b) {
	return {
		OR: [
			{ requesterId: a, addresseeId: b },
			{ requesterId: b, addresseeId: a },
		],
	};
}

// ---------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------

/**
 * True if one of the two players blocked the other.
 * @param {number} userA
 * @param {number} userB
 * @returns {Promise<boolean>}
 */
export async function isBlockedBetween(userA, userB) {
	const block = await prisma.block.findFirst({
		where: {
			OR: [
				{ blockerId: userA, blockedId: userB },
				{ blockerId: userB, blockedId: userA },
			],
		},
		select: { blockerId: true },
	});
	return block !== null;
}

/**
 * Blocks a player. Also deletes the friendship or the pending request between the two.
 * No effect if the player is already blocked. Refused by the database when blocking yourself.
 * @param {number} blockerId
 * @param {number} blockedId
 */
export async function blockUser(blockerId, blockedId) {
	await prisma.$transaction([
		prisma.friendship.deleteMany({ where: between(blockerId, blockedId) }),
		prisma.block.upsert({
			where: { blockerId_blockedId: { blockerId, blockedId } },
			create: { blockerId, blockedId },
			update: {},
		}),
	]);
}

/**
 * Unblocks a player. Returns false if they were not blocked.
 * @param {number} blockerId
 * @param {number} blockedId
 */
export async function unblockUser(blockerId, blockedId) {
	const result = await prisma.block.deleteMany({ where: { blockerId, blockedId } });
	return result.count > 0;
}

/**
 * The players the user blocked (public form).
 * @param {number} userId
 */
export async function getBlockedUsers(userId) {
	const blocks = await prisma.block.findMany({
		where: { blockerId: userId },
		select: { blocked: { select: publicUserSelect } },
		orderBy: { createdAt: 'desc' },
	});
	return blocks.map((b) => b.blocked);
}

// ---------------------------------------------------------------------
// Friend requests
// ---------------------------------------------------------------------

/**
 * Result of sendFriendRequest, so the backend can choose its response:
 * - 'sent': request sent;
 * - 'accepted': the other player had already sent a request, it has just been accepted;
 * - 'already_friends' / 'already_sent': nothing changed;
 * - 'blocked': one of the two blocked the other;
 * - 'self': you cannot add yourself;
 * - 'not_found': the player does not exist.
 * @typedef {'sent' | 'accepted' | 'already_friends' | 'already_sent' | 'blocked' | 'self' | 'not_found'} FriendRequestResult
 */

/**
 * Sends a friend request from fromId to toId.
 * If toId had already sent a request to fromId, it is accepted instead.
 * Handles crossed requests sent at the same moment.
 * @param {number} fromId
 * @param {number} toId
 * @returns {Promise<FriendRequestResult>}
 */
export async function sendFriendRequest(fromId, toId) {
	if (fromId === toId) return 'self';
	const target = await prisma.user.findUnique({ where: { id: toId }, select: { username: true } });
	if (!target || target.username.startsWith('deleted_user_')) return 'not_found';
	if (await isBlockedBetween(fromId, toId)) return 'blocked';

	// Two tries: if the other player sends their request at the same moment, the database refuses
	// ours (trigger); we then read the relationship again, and accept theirs.
	for (let attempt = 0; attempt < 2; attempt++) {
		const existing = await prisma.friendship.findFirst({ where: between(fromId, toId) });
		if (existing?.status === 'accepted') return 'already_friends';
		if (existing && existing.requesterId === fromId) return 'already_sent';
		if (existing) {
			await acceptFriendRequest(fromId, toId);
			return 'accepted';
		}
		try {
			await prisma.friendship.create({ data: { requesterId: fromId, addresseeId: toId } });
			return 'sent';
		} catch (err) {
			if (attempt === 1) throw err;
		}
	}
	throw new Error('sendFriendRequest : etat inattendu');
}

/**
 * Accepts the request requesterId sent to userId. Returns false if there was none.
 * @param {number} userId
 * @param {number} requesterId
 */
export async function acceptFriendRequest(userId, requesterId) {
	const result = await prisma.friendship.updateMany({
		where: { requesterId, addresseeId: userId, status: 'pending' },
		data: { status: 'accepted', acceptedAt: new Date() },
	});
	return result.count > 0;
}

/**
 * Declines the request requesterId sent to userId. Returns false if there was none.
 * @param {number} userId
 * @param {number} requesterId
 */
export async function declineFriendRequest(userId, requesterId) {
	const result = await prisma.friendship.deleteMany({
		where: { requesterId, addresseeId: userId, status: 'pending' },
	});
	return result.count > 0;
}

/**
 * Cancels a request userId sent and that has not been accepted yet.
 * @param {number} userId
 * @param {number} addresseeId
 */
export async function cancelFriendRequest(userId, addresseeId) {
	const result = await prisma.friendship.deleteMany({
		where: { requesterId: userId, addresseeId, status: 'pending' },
	});
	return result.count > 0;
}

/**
 * Pending requests: received and sent, with the public profile of the other player.
 * @param {number} userId
 */
export async function getPendingRequests(userId) {
	const [received, sent] = await Promise.all([
		prisma.friendship.findMany({
			where: { addresseeId: userId, status: 'pending' },
			select: { createdAt: true, requester: { select: publicUserSelect } },
			orderBy: { createdAt: 'desc' },
		}),
		prisma.friendship.findMany({
			where: { requesterId: userId, status: 'pending' },
			select: { createdAt: true, addressee: { select: publicUserSelect } },
			orderBy: { createdAt: 'desc' },
		}),
	]);
	return {
		received: received.map((r) => ({ user: r.requester, sentAt: r.createdAt })),
		sent: sent.map((s) => ({ user: s.addressee, sentAt: s.createdAt })),
	};
}

// ---------------------------------------------------------------------
// Friends
// ---------------------------------------------------------------------

/**
 * Relationship between the logged-in player (userId) and another player, as seen by the logged-in
 * player (buttons of the public profile):
 * - 'friends': friends;
 * - 'request_sent': userId sent a request, not accepted yet;
 * - 'request_received': the other player sent a request to userId;
 * - 'you_blocked': userId blocked the other player;
 * - 'blocked': the other player blocked userId (we do not say who: no request possible);
 * - 'none': no relationship.
 * @param {number} userId
 * @param {number} otherId
 * @returns {Promise<'friends' | 'request_sent' | 'request_received' | 'you_blocked' | 'blocked' | 'none'>}
 */
export async function getRelationship(userId, otherId) {
	const [blocks, friendship] = await Promise.all([
		prisma.block.findMany({
			where: { OR: [{ blockerId: userId, blockedId: otherId }, { blockerId: otherId, blockedId: userId }] },
			select: { blockerId: true },
		}),
		prisma.friendship.findFirst({ where: between(userId, otherId), select: { requesterId: true, status: true } }),
	]);
	// Blocks both ways: their own block is shown first (the player can lift it)
	if (blocks.some((b) => b.blockerId === userId)) return 'you_blocked';
	if (blocks.length > 0) return 'blocked';
	if (!friendship) return 'none';
	if (friendship.status === 'accepted') return 'friends';
	return friendship.requesterId === userId ? 'request_sent' : 'request_received';
}

/**
 * True if the two players are friends.
 * @param {number} userA
 * @param {number} userB
 */
export async function areFriends(userA, userB) {
	const friendship = await prisma.friendship.findFirst({
		where: { ...between(userA, userB), status: 'accepted' },
		select: { requesterId: true },
	});
	return friendship !== null;
}

/**
 * The user's friends, in alphabetical order, with the date since which they are friends.
 * @param {number} userId
 */
export async function getFriends(userId) {
	const friendships = await prisma.friendship.findMany({
		where: { status: 'accepted', OR: [{ requesterId: userId }, { addresseeId: userId }] },
		select: {
			requesterId: true,
			acceptedAt: true,
			requester: { select: friendSelect },
			addressee: { select: friendSelect },
		},
	});
	return friendships
		.map((f) => ({
			...(f.requesterId === userId ? f.addressee : f.requester), // the other player
			friendsSince: f.acceptedAt,
		}))
		.sort((a, b) => a.username.localeCompare(b.username));
}

/**
 * Removes a friend (both ways). Returns false if they were not friends.
 * @param {number} userId
 * @param {number} friendId
 */
export async function removeFriend(userId, friendId) {
	const result = await prisma.friendship.deleteMany({
		where: { ...between(userId, friendId), status: 'accepted' },
	});
	return result.count > 0;
}