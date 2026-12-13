import { useCallback, useEffect, useState } from "react";
import { useSocketPartage } from "./socketPartage.js";

// Conversations with unread private messages (bell notifications: "this player sent you
// a message"). Read again on every message received or sent, after a reconnection, and when the
// Messages page marks a conversation as read (CHAT_LU_EVENT event sent on window).
export const CHAT_LU_EVENT = "chat:lu";

// -> [{ user: { id, username, avatarUrl }, unread, lastMessage }], most recent first
export function useConversationsNonLues() {
	const socket = useSocketPartage();
	const [nonLues, setNonLues] = useState([]);

	const charger = useCallback(() => {
		socket?.emit("chat:conversations", (res) => {
			if (!Array.isArray(res?.conversations)) return;
			setNonLues(
				res.conversations
					.filter((c) => c.unread > 0)
					.map(({ user, unread, lastMessage }) => ({ user, unread, lastMessage }))
			);
		});
	}, [socket]);

	useEffect(() => {
		if (!socket) return undefined;
		charger();
		socket.on("connect", charger);
		socket.on("chat:message", charger);
		window.addEventListener(CHAT_LU_EVENT, charger);
		return () => {
			socket.off("connect", charger);
			socket.off("chat:message", charger);
			window.removeEventListener(CHAT_LU_EVENT, charger);
		};
	}, [socket, charger]);

	return nonLues;
}
