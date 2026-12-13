import { useEffect, useState } from "react";
import { io } from "socket.io-client";

// A single Socket.IO connection for the pages of the site (social updates, chat), shared
// between the components and closed when nobody uses it any more. The game keeps its own
// connections (solo, lobby, multiplayer), opened and closed with the game.
let socket = null;
let utilisateurs = 0;

/** Takes the shared connection (opens it if needed) and counts one more user. */
function prendre() {
	if (!socket) socket = io({ withCredentials: true });
	utilisateurs += 1;
	return socket;
}

/** Releases the connection; closes it when the last user leaves. */
function rendre(courant) {
	utilisateurs -= 1;
	if (utilisateurs === 0 && socket === courant) {
		courant.disconnect();
		socket = null;
	}
}

// Returns the shared connection (null on the first render, while it opens).
export function useSocketPartage() {
	const [courant, setCourant] = useState(null);
	useEffect(() => {
		const s = prendre();
		setCourant(s);
		return () => rendre(s);
	}, []);
	return courant;
}
