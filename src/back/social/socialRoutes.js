import {
	getSessionUser,
	AuthError,
} from '../auth/authService.js';
import {
	blockUser,
	unblockUser,
	getBlockedUsers,
	sendFriendRequest,
	acceptFriendRequest,
	declineFriendRequest,
	cancelFriendRequest,
	getPendingRequests,
	getFriends,
	removeFriend,
	searchUsers,
} from '../database/queries/index.js';
import {
	readJsonBody,
	sendJson,
	extractToken,
	parseRequestUrl,
} from '../auth/httpHelper.js';

/** Positive integer from a URL segment, or null. */
function parsePositiveInt(raw) {
	if (!/^\d+$/.test(raw)) return null;
	const value = Number(raw);
	return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Turns an error into the matching JSON response (session 401, invalid body 400 / 413, others 500). */
function handleCommonError(res, err) {
	if (err instanceof AuthError) {
		return sendJson(res, 401, { error: err.code });
	}
	if (err.message === 'INVALID_JSON') {
		return sendJson(res, 400, { error: 'INVALID_JSON' });
	}
	if (err.message === 'PAYLOAD_TOO_LARGE') {
		return sendJson(res, 413, { error: 'PAYLOAD_TOO_LARGE' });
	}
	console.error(err);
	return sendJson(res, 500, { error: 'Internal server error' });
}

/** Builds the handler of the /api/social routes; returns false when the route is not one of them. */
export function createSocialHandler(deps = {}) {
	const {
		getSession = getSessionUser,
		// Tells the players whose lists (friends, requests, blocks) have just changed:
		// server.js sends 'social:update' to their sockets, the front reloads without refreshing the page.
		notify = () => {},
		social = {
			blockUser,
			unblockUser,
			getBlockedUsers,
			sendFriendRequest,
			acceptFriendRequest,
			declineFriendRequest,
			cancelFriendRequest,
			getPendingRequests,
			getFriends,
			removeFriend,
			searchUsers,
		},
	} = deps;
	// url: already parsed by server.js (otherwise parsed here, e.g. in the tests).
	return async function handleSocialRequest(req, res, url = parseRequestUrl(req)) {
		if (!url) return false;
		const pathname = url.pathname;
		const method = req.method;
		if (!pathname.startsWith('/api/social')) {
			return false;
		}
		let sessionUser;
		try {
			sessionUser = await getSession(extractToken(req));
		} catch (err) {
			return handleCommonError(res, err);
		}
		const userId = sessionUser.id;
		const parts = pathname.split('/').filter(Boolean);
		try {
			// GET /api/social/users?query=...
			if (method === 'GET' && pathname === '/api/social/users') {
				const query = url.searchParams.get('query')?.trim() ?? '';
				const users = query ? await social.searchUsers(query, userId, 10) : [];
				return sendJson(res, 200, { users });
			}
			// GET /api/social/friends
			if (method === 'GET' && pathname === '/api/social/friends') {
				const friends = await social.getFriends(userId);
				return sendJson(res, 200, { friends });
			}
			// DELETE /api/social/friends/:friendId
			if (method === 'DELETE' && parts.length === 4 && parts[2] === 'friends') {
				const friendId = parsePositiveInt(parts[3]);
				if (!friendId) {
					return sendJson(res, 400, { error: 'INVALID_USER_ID' });
				}
				const removed = await social.removeFriend(userId, friendId);
				if (!removed) {
					return sendJson(res, 404, { error: 'FRIENDSHIP_NOT_FOUND' });
				}
				notify([userId, friendId]);
				return sendJson(res, 200, { ok: true });
			}
			// GET /api/social/requests
			if (method === 'GET' && pathname === '/api/social/requests') {
				const requests = await social.getPendingRequests(userId);
				return sendJson(res, 200, requests);
			}
			// POST /api/social/requests/:targetId
			if (method === 'POST' && parts.length === 4 && parts[2] === 'requests') {
				const targetId = parsePositiveInt(parts[3]);
				if (!targetId) {
					return sendJson(res, 400, { error: 'INVALID_USER_ID' });
				}
				const result = await social.sendFriendRequest(userId, targetId);
				if (result === 'sent' || result === 'accepted') notify([userId, targetId]);
				switch (result) {
					case 'sent':
						return sendJson(res, 201, { status: 'sent' });
					case 'accepted':
						return sendJson(res, 200, { status: 'accepted' });
					case 'already_friends':
						return sendJson(res, 409, { error: 'ALREADY_FRIENDS' });
					case 'already_sent':
						return sendJson(res, 409, { error: 'REQUEST_ALREADY_SENT' });
					case 'blocked':
						return sendJson(res, 403, { error: 'BLOCKED' });
					case 'self':
						return sendJson(res, 400, { error: 'CANNOT_ADD_SELF' });
					case 'not_found':
						return sendJson(res, 404, { error: 'USER_NOT_FOUND' });
					default:
						return sendJson(res, 500, { error: 'Internal server error' });
				}
			}
			// POST /api/social/requests/:requesterId/accept
			if (
				method === 'POST' &&
				parts.length === 5 &&
				parts[2] === 'requests' &&
				parts[4] === 'accept'
			) {
				const requesterId = parsePositiveInt(parts[3]);
				if (!requesterId) {
					return sendJson(res, 400, { error: 'INVALID_USER_ID' });
				}
				const accepted = await social.acceptFriendRequest(userId, requesterId);
				if (!accepted) {
					return sendJson(res, 404, { error: 'REQUEST_NOT_FOUND' });
				}
				notify([userId, requesterId]);
				return sendJson(res, 200, { status: 'accepted' });
			}
			// POST /api/social/requests/:requesterId/decline
			if (
				method === 'POST' &&
				parts.length === 5 &&
				parts[2] === 'requests' &&
				parts[4] === 'decline'
			) {
				const requesterId = parsePositiveInt(parts[3]);
				if (!requesterId) {
					return sendJson(res, 400, { error: 'INVALID_USER_ID' });
				}
				const declined = await social.declineFriendRequest(userId, requesterId);
				if (!declined) {
					return sendJson(res, 404, { error: 'REQUEST_NOT_FOUND' });
				}
				notify([userId, requesterId]);
				return sendJson(res, 200, { status: 'declined' });
			}
			// DELETE /api/social/requests/:addresseeId
			if (method === 'DELETE' && parts.length === 4 && parts[2] === 'requests') {
				const addresseeId = parsePositiveInt(parts[3]);
				if (!addresseeId) {
					return sendJson(res, 400, { error: 'INVALID_USER_ID' });
				}
				const cancelled = await social.cancelFriendRequest(userId, addresseeId);
				if (!cancelled) {
					return sendJson(res, 404, { error: 'REQUEST_NOT_FOUND' });
				}
				notify([userId, addresseeId]);
				return sendJson(res, 200, { status: 'cancelled' });
			}
			// GET /api/social/blocks
			if (method === 'GET' && pathname === '/api/social/blocks') {
				const blockedUsers = await social.getBlockedUsers(userId);
				return sendJson(res, 200, { blockedUsers });
			}
			// POST /api/social/blocks/:targetId
			if (method === 'POST' && parts.length === 4 && parts[2] === 'blocks') {
				const targetId = parsePositiveInt(parts[3]);
				if (!targetId) {
					return sendJson(res, 400, { error: 'INVALID_USER_ID' });
				}
				if (targetId === userId) {
					return sendJson(res, 400, { error: 'CANNOT_BLOCK_SELF' });
				}
				await social.blockUser(userId, targetId);
				// The blocked player is notified too: the friendship / request between them was just deleted.
				notify([userId, targetId]);
				return sendJson(res, 200, { status: 'blocked' });
			}
			// DELETE /api/social/blocks/:targetId
			if (method === 'DELETE' && parts.length === 4 && parts[2] === 'blocks') {
				const targetId = parsePositiveInt(parts[3]);
				if (!targetId) {
					return sendJson(res, 400, { error: 'INVALID_USER_ID' });
				}
				const unblocked = await social.unblockUser(userId, targetId);
				if (!unblocked) {
					return sendJson(res, 404, { error: 'BLOCK_NOT_FOUND' });
				}
				notify([userId, targetId]);
				return sendJson(res, 200, { status: 'unblocked' });
			}
			return false;
		} catch (err) {
			return handleCommonError(res, err);
		}
	};
}
