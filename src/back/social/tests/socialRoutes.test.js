import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createSocialHandler } from '../socialRoutes.js';
import { AuthError } from '../../auth/authService.js';

/** Fake social queries, with optional overrides. */
function createMockSocial(overrides = {}) {
	return {
		blockUser: async () => ({}),
		unblockUser: async () => true,
		getBlockedUsers: async () => [],
		sendFriendRequest: async () => 'sent',
		acceptFriendRequest: async () => true,
		declineFriendRequest: async () => true,
		cancelFriendRequest: async () => true,
		getPendingRequests: async () => ({ incoming: [], outgoing: [] }),
		getFriends: async () => [],
		removeFriend: async () => true,
		searchUsers: async () => [],
		...overrides,
	};
}

/** Starts a real HTTP server on a random port with this handler. */
function startTestServer(handler) {
	return new Promise((resolve) => {
		const server = http.createServer(async (req, res) => {
			const handled = await handler(req, res);
			if (handled === false) {
				res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
				res.end(JSON.stringify({ error: 'Not Found' }));
			}
		});
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address();
			resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
		});
	});
}

/** Runs fn against a test server built with these dependencies, then closes it. */
async function withServer(deps, fn) {
	const handler = createSocialHandler(deps);
	const { server, baseUrl } = await startTestServer(handler);
	try {
		await fn(baseUrl);
	} finally {
		server.close();
	}
}

test('Social test: returns 401 when session is invalid on /api/social routes', async () => {
	await withServer(
		{
			getSession: async () => {
				throw new AuthError('UNAUTHORIZED');
			},
			social: createMockSocial(),
		},
		async (baseUrl) => {
			for (const [path, method] of [
				['/api/social/friends', 'GET'],
				['/api/social/requests', 'GET'],
				['/api/social/requests/2', 'POST'],
				['/api/social/blocks', 'GET'],
				['/api/social/unknown', 'GET'],
			]) {
				const res = await fetch(`${baseUrl}${path}`, { method });
				const body = await res.json();
				assert.equal(res.status, 401);
				assert.equal(body.error, 'UNAUTHORIZED');
			}
		}
	);
});

test('Social test: returns false for routes outside /api/social', async () => {
	await withServer(
		{
			getSession: async () => ({ id: 1 }),
			social: createMockSocial(),
		},
		async (baseUrl) => {
			const res = await fetch(`${baseUrl}/api/auth/me`);
			assert.equal(res.status, 404);
		}
	);
});

test('Social test: validates positive integer user IDs across parameterized routes', async () => {
	const invalidIds = ['0', '-3', '12abc', '99999999999999999999'];

	await withServer(
		{
			getSession: async () => ({ id: 1 }),
			social: createMockSocial(),
		},
		async (baseUrl) => {
			for (const badId of invalidIds) {
				const cases = [
					[`/api/social/friends/${badId}`, 'DELETE'],
					[`/api/social/requests/${badId}`, 'POST'],
					[`/api/social/requests/${badId}/accept`, 'POST'],
					[`/api/social/requests/${badId}/decline`, 'POST'],
					[`/api/social/requests/${badId}`, 'DELETE'],
					[`/api/social/blocks/${badId}`, 'POST'],
					[`/api/social/blocks/${badId}`, 'DELETE'],
				];

				for (const [path, method] of cases) {
					const res = await fetch(`${baseUrl}${path}`, { method });
					const body = await res.json();
					assert.equal(res.status, 400, `Expected 400 for ${method} ${path}`);
					assert.equal(body.error, 'INVALID_USER_ID');
				}
			}
		}
	);
});

test('Social test: GET /api/social/friends returns friends list for authenticated user', async () => {
	const expectedFriends = [{ id: 2, username: 'alice' }];

	await withServer(
		{
			getSession: async () => ({ id: 10 }),
			social: createMockSocial({
				getFriends: async (userId) => {
					assert.equal(userId, 10);
					return expectedFriends;
				},
			}),
		},
		async (baseUrl) => {
			const res = await fetch(`${baseUrl}/api/social/friends`);
			const body = await res.json();
			assert.equal(res.status, 200);
			assert.deepEqual(body, { friends: expectedFriends });
		}
	);
});

test('Social test: GET /api/social/users searches excluding the current user', async () => {
	const expectedUsers = [{ id: 2, username: 'alice' }];

	await withServer(
		{
			getSession: async () => ({ id: 10 }),
			social: createMockSocial({
				searchUsers: async (query, excludeUserId, take) => {
					assert.equal(query, 'ali');
					assert.equal(excludeUserId, 10);
					assert.equal(take, 10);
					return expectedUsers;
				},
			}),
		},
		async (baseUrl) => {
			const res = await fetch(`${baseUrl}/api/social/users?query=ali`);
			assert.equal(res.status, 200);
			assert.deepEqual(await res.json(), { users: expectedUsers });
		}
	);
});

test('Social test: DELETE /api/social/friends/:friendId handles success and not found', async () => {
	let shouldExist = true;

	await withServer(
		{
			getSession: async () => ({ id: 1 }),
			social: createMockSocial({
				removeFriend: async (userId, friendId) => {
					assert.equal(userId, 1);
					assert.equal(friendId, 5);
					return shouldExist;
				},
			}),
		},
		async (baseUrl) => {
			const okRes = await fetch(`${baseUrl}/api/social/friends/5`, { method: 'DELETE' });
			assert.equal(okRes.status, 200);
			assert.deepEqual(await okRes.json(), { ok: true });

			shouldExist = false;
			const missingRes = await fetch(`${baseUrl}/api/social/friends/5`, { method: 'DELETE' });
			assert.equal(missingRes.status, 404);
			assert.deepEqual(await missingRes.json(), { error: 'FRIENDSHIP_NOT_FOUND' });
		}
	);
});

test('Social test: GET /api/social/requests returns pending requests', async () => {
	const pending = {
		incoming: [{ id: 2, username: 'bob' }],
		outgoing: [{ id: 3, username: 'charlie' }],
	};

	await withServer(
		{
			getSession: async () => ({ id: 1 }),
			social: createMockSocial({
				getPendingRequests: async (userId) => {
					assert.equal(userId, 1);
					return pending;
				},
			}),
		},
		async (baseUrl) => {
			const res = await fetch(`${baseUrl}/api/social/requests`);
			assert.equal(res.status, 200);
			assert.deepEqual(await res.json(), pending);
		}
	);
});

test('Social test: POST /api/social/requests/:targetId maps all service statuses properly', async () => {
	const statusMatrix = [
		['sent', 201, { status: 'sent' }],
		['accepted', 200, { status: 'accepted' }],
		['already_friends', 409, { error: 'ALREADY_FRIENDS' }],
		['already_sent', 409, { error: 'REQUEST_ALREADY_SENT' }],
		['blocked', 403, { error: 'BLOCKED' }],
		['self', 400, { error: 'CANNOT_ADD_SELF' }],
		['not_found', 404, { error: 'USER_NOT_FOUND' }],
		['unexpected_state', 500, { error: 'Internal server error' }],
	];

	for (const [serviceResult, expectedStatus, expectedBody] of statusMatrix) {
		await withServer(
			{
				getSession: async () => ({ id: 1 }),
				social: createMockSocial({
					sendFriendRequest: async (userId, targetId) => {
						assert.equal(userId, 1);
						assert.equal(targetId, 4);
						return serviceResult;
					},
				}),
			},
			async (baseUrl) => {
				const res = await fetch(`${baseUrl}/api/social/requests/4`, { method: 'POST' });
				assert.equal(res.status, expectedStatus);
				assert.deepEqual(await res.json(), expectedBody);
			}
		);
	}
});

test('Social test: accept, decline, and cancel friend requests handle found and not found cases', async () => {
	let found = true;

	await withServer(
		{
			getSession: async () => ({ id: 1 }),
			social: createMockSocial({
				acceptFriendRequest: async (userId, requesterId) => {
					assert.deepEqual([userId, requesterId], [1, 7]);
					return found;
				},
				declineFriendRequest: async (userId, requesterId) => {
					assert.deepEqual([userId, requesterId], [1, 7]);
					return found;
				},
				cancelFriendRequest: async (userId, addresseeId) => {
					assert.deepEqual([userId, addresseeId], [1, 7]);
					return found;
				},
			}),
		},
		async (baseUrl) => {
			let res = await fetch(`${baseUrl}/api/social/requests/7/accept`, { method: 'POST' });
			assert.equal(res.status, 200);
			assert.deepEqual(await res.json(), { status: 'accepted' });

			res = await fetch(`${baseUrl}/api/social/requests/7/decline`, { method: 'POST' });
			assert.equal(res.status, 200);
			assert.deepEqual(await res.json(), { status: 'declined' });

			res = await fetch(`${baseUrl}/api/social/requests/7`, { method: 'DELETE' });
			assert.equal(res.status, 200);
			assert.deepEqual(await res.json(), { status: 'cancelled' });

			found = false;

			res = await fetch(`${baseUrl}/api/social/requests/7/accept`, { method: 'POST' });
			assert.equal(res.status, 404);
			assert.deepEqual(await res.json(), { error: 'REQUEST_NOT_FOUND' });

			res = await fetch(`${baseUrl}/api/social/requests/7/decline`, { method: 'POST' });
			assert.equal(res.status, 404);
			assert.deepEqual(await res.json(), { error: 'REQUEST_NOT_FOUND' });

			res = await fetch(`${baseUrl}/api/social/requests/7`, { method: 'DELETE' });
			assert.equal(res.status, 404);
			assert.deepEqual(await res.json(), { error: 'REQUEST_NOT_FOUND' });
		}
	);
});

test('Social test: GET /api/social/blocks returns blocked users list', async () => {
	const blockedUsers = [{ id: 8, username: 'mallory' }];

	await withServer(
		{
			getSession: async () => ({ id: 1 }),
			social: createMockSocial({
				getBlockedUsers: async (userId) => {
					assert.equal(userId, 1);
					return blockedUsers;
				},
			}),
		},
		async (baseUrl) => {
			const res = await fetch(`${baseUrl}/api/social/blocks`);
			assert.equal(res.status, 200);
			assert.deepEqual(await res.json(), { blockedUsers });
		}
	);
});

test('Social test: POST /api/social/blocks/:targetId prevents self-blocking and blocks valid targets', async () => {
	let calledWith = null;

	await withServer(
		{
			getSession: async () => ({ id: 1 }),
			social: createMockSocial({
				blockUser: async (userId, targetId) => {
					calledWith = [userId, targetId];
				},
			}),
		},
		async (baseUrl) => {
			const selfRes = await fetch(`${baseUrl}/api/social/blocks/1`, { method: 'POST' });
			assert.equal(selfRes.status, 400);
			assert.deepEqual(await selfRes.json(), { error: 'CANNOT_BLOCK_SELF' });
			assert.equal(calledWith, null);

			const okRes = await fetch(`${baseUrl}/api/social/blocks/9`, { method: 'POST' });
			assert.equal(okRes.status, 200);
			assert.deepEqual(await okRes.json(), { status: 'blocked' });
			assert.deepEqual(calledWith, [1, 9]);
		}
	);
});

// Live updates: after each successful action, both players involved are notified
// (server.js sends them 'social:update'). A refused action or a read notifies nobody.
test('Social test: successful actions notify both players, failures and reads do not', async () => {
	const calls = [];
	await withServer(
		{
			getSession: async () => ({ id: 1, username: 'alice' }),
			social: createMockSocial(),
			notify: (ids) => calls.push(ids),
		},
		async (baseUrl) => {
			const actions = [
				['POST', '/api/social/requests/2'],
				['POST', '/api/social/requests/3/accept'],
				['POST', '/api/social/requests/4/decline'],
				['DELETE', '/api/social/requests/5'],
				['DELETE', '/api/social/friends/6'],
				['POST', '/api/social/blocks/7'],
				['DELETE', '/api/social/blocks/8'],
			];
			for (const [method, path] of actions) {
				const res = await fetch(`${baseUrl}${path}`, { method });
				assert.ok(res.ok, `${method} ${path} -> ${res.status}`);
			}
			assert.deepEqual(calls, [[1, 2], [1, 3], [1, 4], [1, 5], [1, 6], [1, 7], [1, 8]]);

			calls.length = 0;
			await fetch(`${baseUrl}/api/social/friends`);
			await fetch(`${baseUrl}/api/social/requests`);
			assert.deepEqual(calls, []);
		}
	);
	calls.length = 0;
	await withServer(
		{
			getSession: async () => ({ id: 1, username: 'alice' }),
			social: createMockSocial({
				sendFriendRequest: async () => 'already_sent',
				acceptFriendRequest: async () => false,
				removeFriend: async () => false,
			}),
			notify: (ids) => calls.push(ids),
		},
		async (baseUrl) => {
			await fetch(`${baseUrl}/api/social/requests/2`, { method: 'POST' });
			await fetch(`${baseUrl}/api/social/requests/3/accept`, { method: 'POST' });
			await fetch(`${baseUrl}/api/social/friends/6`, { method: 'DELETE' });
			assert.deepEqual(calls, []);
		}
	);
});
