import { DurableObject } from "cloudflare:workers";
import * as G from "./game.js";

const NAMES = ['Andy', 'Chris', 'Dave', 'Nick'];
const NEXT_GAME_MS = 20000;   // after a game ends, the next one is dealt after this long (or when someone clicks Next game)

// Worker: player sockets and /reset go to the single Durable Object; everything else is a static file from ./public
export default {
	async fetch(request, env) {
		const path = new URL(request.url).pathname.toLowerCase();
		const stub = () => env.DOMINO.get(env.DOMINO.idFromName("table"));

		if (path === "/reset") return stub().fetch(request);

		if (NAMES.some(n => path === "/" + n.toLowerCase())) {
			if (request.headers.get("Upgrade") !== "websocket") {
				return new Response("Worker expected Upgrade: websocket", { status: 426 });
			}
			if (request.method !== "GET") return new Response("Worker expected GET method", { status: 400 });
			return stub().fetch(request);
		}

		return env.ASSETS ? env.ASSETS.fetch(request) : new Response("Not found", { status: 404 });
	},
};

export class DominoServer extends DurableObject {
	sessions;

	constructor(ctx, env) {
		super(ctx, env);
		// Rebuild the session map from sockets the runtime kept open while this object hibernated.
		this.sessions = new Map();
		for (const ws of this.ctx.getWebSockets()) {
			const info = ws.deserializeAttachment();
			if (info) this.sessions.set(ws, info);
		}
		const saved = this.ctx.storage.kv.get("state");
		if (saved) {
			this.state = saved;
			this.reseatSessions();
		} else {
			this.newMatch(1);
		}
	}

	save() {
		this.ctx.storage.kv.put("state", this.state);
	}

	newMatch(matchNo) {
		this.state = G.newMatch(NAMES, matchNo);
		this.state.connected = [0, 0, 0, 0];
		this.reseatSessions();   // open sockets follow their player to the new seat
		this.save();
	}

	nextGame() {
		const s = this.state;
		if (!s.gameOver || s.matchOver) return;
		G.newGame(s);
		s.nextGameAt = 0;
		this.ctx.storage.deleteAlarm();
	}

	async alarm() {
		this.nextGame();
		this.save();
		this.broadcast();
	}

	// What one seat is allowed to see
	tableState(seat) {
		const s = this.state;
		const showAll = s.gameOver;
		return {
			matchNo: s.matchNo,
			gameNo: s.gameNo,
			players: s.players,
			connected: s.connected,
			scores: s.scores,
			target: G.TARGET,
			poser: s.poser,
			turn: s.turn,
			line: s.line,
			poseIdx: s.poseIdx || 0,
			lastPlay: s.lastPlay,
			// own hand face up; others only as a count, until the game ends
			hands: s.hands.map((h, i) => (showAll || i === seat - 1) ? h : h.length),
			pips: showAll ? s.hands.map(G.handValue) : null,
			// tiles this seat can play now, with the sides each fits
			moves: seat > 0 && s.turn === seat
				? Object.fromEntries(G.playable(s.line, s.hands[seat - 1]).map(t => [t, G.sidesFor(s.line, t)]))
				: {},
			gameOver: s.gameOver,
			result: s.result,
			matchOver: s.matchOver,
			winner: s.matchOver ? s.winner : -1,
			nextGameAt: s.nextGameAt || 0,
			serverNow: Date.now(),
			log: s.log.join('\n'),
			seat,
		};
	}

	async fetch(request) {
		const name = new URL(request.url).pathname.split("/").filter(Boolean).pop() ?? "";

		if (name.toLowerCase() === "reset") {
			this.newMatch(this.state.matchNo + 1);
			await this.ctx.storage.deleteAlarm();
			this.broadcast();
			return new Response("New match " + this.state.matchNo);
		}

		const seat = this.seatOf(name);
		const [client, server] = Object.values(new WebSocketPair());
		this.ctx.acceptWebSocket(server);
		if (seat > 0) this.state.connected[seat - 1] = 1;
		const info = { id: crypto.randomUUID(), name, seat };
		this.sessions.set(server, info);
		server.serializeAttachment(info);
		this.broadcast();
		return new Response(null, { status: 101, webSocket: client });
	}

	async webSocketMessage(ws, message) {
		const info = this.sessions.get(ws);
		const seat = info ? info.seat : 0;
		const s = this.state;
		let msg;
		try { msg = JSON.parse(message); } catch { return; }

		if (msg.action === 'Chat' && typeof msg.text === 'string' && msg.text.trim()) {
			const who = (seat > 0 ? s.players[seat - 1] : info?.name) || 'Unknown';
			G.addLog(s, who + ': ' + msg.text.trim().slice(0, 300));
		}
		else if (msg.action === 'Play' && seat > 0) {
			const err = G.play(s, seat, String(msg.tile), msg.side === 'R' ? 'R' : 'L');
			if (err) {
				try { ws.send(JSON.stringify({ error: err })); } catch {}
				return;
			}
			if (s.gameOver && !s.matchOver) {
				s.nextGameAt = Date.now() + NEXT_GAME_MS;
				await this.ctx.storage.setAlarm(s.nextGameAt);
			}
		}
		else if (msg.action === 'NextGame') {
			this.nextGame();
		}
		else if (msg.action === 'NewMatch' && s.matchOver) {
			this.newMatch(s.matchNo + 1);
		}
		else return;

		this.save();
		this.broadcast();
	}

	async webSocketClose(ws) { return this.handleConnectionClose(ws); }
	async webSocketError(ws) { return this.handleConnectionClose(ws); }

	seatOf(name) {
		return this.state.players.findIndex(p => p.toLowerCase() === String(name).toLowerCase()) + 1;
	}

	reseatSessions() {
		const s = this.state;
		s.connected = s.players.map(() => 0);
		this.sessions.forEach((info, ws) => {
			info.seat = this.seatOf(info.name);
			if (info.seat > 0) s.connected[info.seat - 1] = 1;
			ws.serializeAttachment(info);
		});
	}

	broadcast() {
		this.sessions.forEach((info, ws) => {
			try { ws.send(JSON.stringify(this.tableState(info.seat))); }
			catch (err) { console.error("send failed", err); }
		});
	}

	async handleConnectionClose(ws) {
		const info = this.sessions.get(ws);
		this.sessions.delete(ws);
		if (info && info.seat > 0 && ![...this.sessions.values()].some(s => s.seat === info.seat)) {
			this.state.connected[info.seat - 1] = 0;
		}
		this.broadcast();
		try { ws.close(1000, "closing"); } catch {}
	}
}
