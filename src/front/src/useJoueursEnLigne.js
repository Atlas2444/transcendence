import { useCallback, useEffect, useRef, useState } from "react";
import { useSocketPartage } from "./socketPartage.js";

// Players connected to the site (ids), to show "Online / Offline" outside the Messages page.
// Same source as the "Players online" module: 'chat:online' (without yourself or blocks), asked
// again when the server announces an arrival or a departure ('chat:online:changed', grouped over 300 ms)
// and after a reconnection.
// Returns statut(id, lastSeenAt) -> { online, vuLe }: online is null as long as the list is not
// known; a player seen leaving while the page is open is "seen" at that moment (the
// lastSeenAt loaded with the page would be too old).
export function useJoueursEnLigne() {
	const socket = useSocketPartage();
	const [ids, setIds] = useState(null);
	const [departs, setDeparts] = useState(() => new Map()); // id -> date of the departure seen here
	const precedents = useRef(null);

	useEffect(() => {
		if (!socket) return undefined;
		let actif = true;
		let timer = null;
		/** Asks the server for the players online. */
		const charger = () => {
			socket.emit("chat:online", (res) => {
				if (!actif || !Array.isArray(res?.users)) return;
				const nouveaux = new Set(res.users.map((u) => u.id));
				const avant = precedents.current;
				precedents.current = nouveaux;
				const partis = avant ? [...avant].filter((id) => !nouveaux.has(id)) : [];
				if (partis.length > 0) {
					const maintenant = new Date().toISOString();
					setDeparts((m) => new Map([...m, ...partis.map((id) => [id, maintenant])]));
				}
				setIds(nouveaux);
			});
		};
		/** Asks again, grouped over 300 ms. */
		const surChangement = () => {
			clearTimeout(timer);
			timer = setTimeout(charger, 300);
		};
		charger();
		socket.on("chat:online:changed", surChangement);
		socket.on("connect", charger);
		return () => {
			actif = false;
			clearTimeout(timer);
			socket.off("chat:online:changed", surChangement);
			socket.off("connect", charger);
		};
	}, [socket]);

	return useCallback(
		(id, lastSeenAt = null) => ({
			online: ids ? ids.has(id) : null,
			vuLe: departs.get(id) ?? lastSeenAt,
		}),
		[ids, departs]
	);
}
