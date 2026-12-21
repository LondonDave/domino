// Latin partnership dominoes: pure game logic (no Cloudflare APIs), so it can be tested with node.
// Seats are numbered 1-4 and play goes to the left: 1 -> 2 -> 3 -> 4 -> 1.
// Partners sit opposite: team 0 = seats 1 & 3, team 1 = seats 2 & 4.
// A tile is a string "a-b" with a <= b, e.g. "3-5".

export const TARGET = 200;   // first team to this many points wins the match

export const ALL_TILES = [];
for (let a = 0; a <= 6; a++) for (let b = a; b <= 6; b++) ALL_TILES.push(a + '-' + b);

export const pips = t => t.split('-').map(Number);
export const tileValue = t => pips(t)[0] + pips(t)[1];
export const handValue = hand => hand.reduce((n, t) => n + tileValue(t), 0);
export const teamOf = seat => (seat - 1) % 2;
export const nextSeat = seat => seat % 4 + 1;

// Uniform random integer 0..n-1 from Web Crypto (available in Workers and node 19+)
export function randInt(n) {
	const buf = new Uint32Array(1);
	const limit = Math.floor(0x100000000 / n) * n;   // reject the top slice to avoid modulo bias
	do crypto.getRandomValues(buf); while (buf[0] >= limit);
	return buf[0] % n;
}

export function shuffle(arr) {
	const a = arr.slice();
	for (let i = a.length - 1; i > 0; i--) {
		const j = randInt(i + 1);
		[a[i], a[j]] = [a[j], a[i]];
	}
	return a;
}

// Open ends of the line [left, right], or null before the pose
export function ends(line) {
	return line.length ? [line[0][0], line[line.length - 1][1]] : null;
}

// Sides ('L'/'R') a tile can go on. Before the pose any tile is playable (returned as ['L']).
export function sidesFor(line, tile) {
	const e = ends(line);
	if (!e) return ['L'];
	const [a, b] = pips(tile);
	const out = [];
	if (a === e[0] || b === e[0]) out.push('L');
	// a tile that fits both ends equally (same number on both ends) needs no choice
	if ((a === e[1] || b === e[1]) && !(out.length && e[0] === e[1])) out.push('R');
	return out;
}

export const playable = (line, hand) => hand.filter(t => sidesFor(line, t).length > 0);

// Start a match: random seats, random first poser, then deal the first game.
export function newMatch(names, matchNo = 1) {
	const s = {
		matchNo,
		players: shuffle(names),
		scores: [0, 0],
		gameNo: 0,
		poser: 0,
		matchOver: false,
		log: [],
	};
	s.poser = randInt(4) + 1;   // newGame moves it one seat on, which is still a random seat
	newGame(s);
	return s;
}

// Deal a new game: 7 tiles each, the pose rotates one seat to the left.
export function newGame(s) {
	s.gameNo++;
	s.poser = nextSeat(s.poser);
	const deck = shuffle(ALL_TILES);
	s.hands = [0, 1, 2, 3].map(i => sortHand(deck.slice(i * 7, i * 7 + 7)));
	s.line = [];          // oriented tiles [left, right] from left to right
	s.poseIdx = 0;        // index of the pose in s.line (tiles played on the left end push it along)
	s.turn = s.poser;
	s.passes = 0;
	s.gameOver = false;
	s.result = null;      // { kind: 'domino'|'block', seat, team, points, teamPips }
	s.lastPlay = null;    // { seat, tile, side } or { seat, pass: true }
	addLog(s, `--- Game ${s.gameNo}: ${s.players[s.poser - 1]} to pose ---`);
	return s;
}

function sortHand(hand) {
	return hand.sort((x, y) => ALL_TILES.indexOf(x) - ALL_TILES.indexOf(y));
}

export function addLog(s, line) {
	s.log.push(line);
	if (s.log.length > 200) s.log.splice(0, s.log.length - 200);
}

// Play a tile. Returns an error string, or '' on success.
export function play(s, seat, tile, side) {
	if (s.gameOver || s.matchOver) return 'The game is over';
	if (seat !== s.turn) return 'Not your turn';
	const hand = s.hands[seat - 1];
	if (!hand.includes(tile)) return 'You do not hold that tile';
	const sides = sidesFor(s.line, tile);
	if (!sides.length) return 'That tile does not fit';
	if (!sides.includes(side)) side = sides[0];

	const [a, b] = pips(tile);
	const e = ends(s.line);
	if (!e) s.line.push([a, b]);
	else if (side === 'L') { s.line.unshift(b === e[0] ? [a, b] : [b, a]); s.poseIdx = (s.poseIdx || 0) + 1; }
	else s.line.push(a === e[1] ? [a, b] : [b, a]);

	hand.splice(hand.indexOf(tile), 1);
	s.passes = 0;
	s.lastPlay = { seat, tile, side };
	addLog(s, `${s.players[seat - 1]} plays ${tile}`);

	if (hand.length === 0) {
		const points = s.hands.reduce((n, h) => n + handValue(h), 0);
		endGame(s, { kind: 'domino', seat, team: teamOf(seat), points });
		return '';
	}
	advance(s, seat);
	return '';
}

// Move the turn on from `seat`, passing automatically for anyone who cannot play.
// Four passes in a row (everyone, including the last player) blocks the game.
function advance(s, seat) {
	let next = nextSeat(seat);
	while (playable(s.line, s.hands[next - 1]).length === 0) {
		s.passes++;
		addLog(s, `${s.players[next - 1]} passes`);
		s.lastPlay = { seat: next, pass: true };
		if (s.passes >= 4) return block(s);
		next = nextSeat(next);
	}
	s.turn = next;
}

// Blocked game: the team holding fewer pips scores every pip left; equal totals score nothing.
export function block(s) {
	const teamPips = [0, 0];
	s.hands.forEach((h, i) => { teamPips[teamOf(i + 1)] += handValue(h); });
	const points = teamPips[0] + teamPips[1];
	const team = teamPips[0] < teamPips[1] ? 0 : teamPips[1] < teamPips[0] ? 1 : -1;
	endGame(s, { kind: 'block', seat: 0, team, points: team < 0 ? 0 : points, teamPips });
}

export function teamName(s, team) {
	return s.players[team] + ' & ' + s.players[team + 2];
}

function endGame(s, result) {
	s.gameOver = true;
	s.turn = 0;
	s.result = result;
	if (result.team >= 0) s.scores[result.team] += result.points;
	if (result.kind === 'domino') addLog(s, `${s.players[result.seat - 1]} dominoes! ${teamName(s, result.team)} score ${result.points}`);
	else if (result.team >= 0) addLog(s, `Blocked (${result.teamPips.join(' v ')} pips): ${teamName(s, result.team)} score ${result.points}`);
	else addLog(s, `Blocked and drawn (${result.teamPips.join(' v ')} pips): no score`);
	addLog(s, `Score: ${teamName(s, 0)} ${s.scores[0]}, ${teamName(s, 1)} ${s.scores[1]}`);
	const winner = s.scores[0] >= TARGET ? 0 : s.scores[1] >= TARGET ? 1 : -1;
	if (winner >= 0) {
		s.matchOver = true;
		s.winner = winner;
		addLog(s, `*** ${teamName(s, winner)} win the match ${s.scores[winner]} - ${s.scores[1 - winner]} ***`);
	}
}
