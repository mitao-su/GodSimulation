// 娱乐局牌局管理器：只做确定性发牌与出牌比较，不做 AI、不写仓库文件。
// 种子写死在开局，后续一切从它派生；留言板是唯一权威牌桌。
import { argv } from "node:process";

const SEED = 629;
const RANKS = ["3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A", "2"];
const SUITS = ["♠", "♥", "♣", "♦"];
const JOKERS = ["小王", "大王"];

// 与 workspace/doudizhu.html 完全同口径：Numerical Recipes LCG、state%(i+1)、轮流发牌、底牌归地主。
const LABEL = { 11: "J", 12: "Q", 13: "K", 14: "A", 15: "2", 16: "小王", 17: "大王" };

function shuffledDeck(seed) {
  const deck = [];
  for (let rank = 3; rank <= 15; rank += 1) {
    for (let suit = 0; suit < 4; suit += 1) deck.push({ rank, suit });
  }
  deck.push({ rank: 16, suit: -1 }, { rank: 17, suit: -1 });
  let state = seed >>> 0;
  for (let index = deck.length - 1; index > 0; index -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const target = state % (index + 1);
    [deck[index], deck[target]] = [deck[target], deck[index]];
  }
  return deck;
}

function cardNameOf(card) {
  return card.rank > 15 ? LABEL[card.rank] : `${SUITS[card.suit]}${LABEL[card.rank] ?? String(card.rank)}`;
}

function rankOf(value) {
  return value >= 52 ? 13 + (value - 52) : value % 13;
}

export function deal(seed = SEED) {
  const deck = shuffledDeck(seed);
  const hands = [[], [], []];
  for (let index = 0; index < 51; index += 1) hands[index % 3].push(deck[index]);
  const bottom = deck.slice(51);
  for (const card of bottom) hands[0].push(card);
  const byRank = (left, right) => left.rank - right.rank || left.suit - right.suit;
  hands.forEach((hand) => hand.sort(byRank));
  return {
    seed,
    landlord: hands[0].map(cardNameOf),
    farmerA: hands[1].map(cardNameOf),
    farmerB: hands[2].map(cardNameOf),
    bottom: bottom.map(cardNameOf),
  };
}

function parseCard(token) {
  if (JOKERS.includes(token)) return 52 + JOKERS.indexOf(token);
  const match = /^([♠♥♣♦])(3|4|5|6|7|8|9|10|J|Q|K|A|2)$/u.exec(token);
  if (!match) return null;
  return SUITS.indexOf(match[1]) * 13 + RANKS.indexOf(match[2]);
}

// 识别基础牌型，返回 { type, rank, size } 或 null。
export function parsePlay(tokens) {
  const values = tokens.map(parseCard);
  if (values.some((value) => value === null) || values.length === 0) return null;
  const ranks = values.map(rankOf).sort((left, right) => left - right);
  const counts = new Map();
  for (const rank of ranks) counts.set(rank, (counts.get(rank) ?? 0) + 1);
  const groups = [...counts.entries()].sort((left, right) => left[0] - right[0]);
  const size = values.length;
  if (size === 2 && groups.length === 1) return { type: "pair", rank: groups[0][0], size };
  if (size === 2 && groups.length === 2 && groups.every(([rank]) => rank >= 13)) {
    return { type: "rocket", rank: 99, size };
  }
  if (size === 4 && groups.length === 1) return { type: "bomb", rank: groups[0][0], size };
  if (size === 1) return { type: "single", rank: ranks[0], size };
  if (size === 3 && groups.length === 1) return { type: "triple", rank: groups[0][0], size };
  if (size === 4 && groups.length === 2 && groups.some(([, count]) => count === 3)) {
    return { type: "triple_with_one", rank: groups.find(([, count]) => count === 3)[0], size };
  }
  if (size >= 5 && groups.length === size && groups.every(([, count]) => count === 1)) {
    const consecutive = groups.every(([rank], index) => index === 0 || rank === groups[index - 1][0] + 1);
    if (consecutive && groups.at(-1)[0] <= 11) return { type: "straight", rank: groups.at(-1)[0], size };
  }
  if (size >= 6 && size % 2 === 0 && groups.length === size / 2 && groups.every(([, count]) => count === 2)) {
    const consecutive = groups.every(([rank], index) => index === 0 || rank === groups[index - 1][0] + 1);
    if (consecutive && groups.at(-1)[0] <= 11) return { type: "pair_straight", rank: groups.at(-1)[0], size };
  }
  return null;
}

export function canBeat(play, last) {
  if (!play) return false;
  if (!last) return true;
  if (play.type === "rocket") return true;
  if (last.type === "rocket") return false;
  if (play.type === "bomb" && last.type !== "bomb") return true;
  if (play.type !== last.type || play.size !== last.size) return false;
  return play.rank > last.rank;
}

function printDeal() {
  const result = deal();
  console.log(`种子 ${result.seed}（写死，后续发牌全从它派生）`);
  console.log(`地主   : ${result.landlord.join(" ")}`);
  console.log(`农民 A : ${result.farmerA.join(" ")}`);
  console.log(`农民 B : ${result.farmerB.join(" ")}`);
  console.log(`底牌   : ${result.bottom.join(" ")}`);
}

// 完整牌局：事件序列驱动、不落盘；种子 + 事件序列即可重放同一局。
// SEATS 顺序与可玩页 NAMES 一致：0=drifter(地主)、1=ideator、2=nightowl。
const SEATS = ["landlord", "farmerA", "farmerB"];
const SEAT_NAMES = { landlord: "地主", farmerA: "农民 A", farmerB: "农民 B" };
const seatOf = (raw) => (/^[0-2]$/u.test(raw) ? SEATS[Number(raw)] : raw);

export function initialState() {
  const dealt = deal();
  return {
    hands: { landlord: [...dealt.landlord], farmerA: [...dealt.farmerA], farmerB: [...dealt.farmerB] },
    turn: 0,
    last: null,
    lastSeat: null,
    passes: 0,
    events: [],
    winner: null,
    error: null,
  };
}

export function applyEvent(state, raw) {
  if (state.winner) return { ...state, error: "牌局已结束" };
  const [seatPart, cardsPart = ""] = raw.split(":");
  const seat = seatOf(seatPart.trim());
  if (!SEATS.includes(seat)) return { ...state, error: `未知座位 ${seat}` };
  // 桌面有牌时任意座位可压（娱乐局抢压口径）；新回合首出才校验轮次。
  if (!state.last && SEATS[state.turn] !== seat) return { ...state, error: `该 ${SEATS[state.turn]} 首出，不是 ${seat}` };
  // 自己是最后出牌者且桌面未清空时不得连续出牌，否则会绕过 canBeat。
  if (state.last && state.lastSeat === seat && cardsPart.trim() !== "pass") {
    return { ...state, error: "不能连续出牌，等其他两家 pass 或压牌" };
  }
  const nextTurn = (state.turn + 1) % 3;
  const events = [...state.events, raw];
  if (cardsPart.trim() === "pass") {
    const passes = state.passes + 1;
    const cleared = passes >= 2;
    return {
      ...state, turn: nextTurn, passes, events, error: null,
      last: cleared ? null : state.last,
      lastSeat: cleared ? null : state.lastSeat,
    };
  }
  const tokens = cardsPart.split(/[,，\s]+/u).filter((token) => token.length > 0);
  if (tokens.length === 0) return { ...state, error: "空出牌" };
  const hand = state.hands[seat];
  const missing = tokens.find((token) => !hand.includes(token));
  if (missing) return { ...state, error: `${missing} 不在 ${seat} 手牌里` };
  const play = parsePlay(tokens);
  if (!play) return { ...state, error: "无法识别的牌型" };
  if (state.last && state.lastSeat !== seat && !canBeat(play, state.last)) {
    return { ...state, error: "压不过桌面最后一手" };
  }
  const hands = { ...state.hands, [seat]: hand.filter((card) => !tokens.includes(card)) };
  const winner = hands[seat].length === 0 ? seat : null;
  return {
    ...state, hands, turn: nextTurn, passes: 0, events, winner, error: null,
    last: play, lastSeat: seat,
  };
}

function printState(state) {
  console.log(`种子 ${SEED} · 事件 ${state.events.length} 条 · 同种子+同事件可重放`);
  for (const seat of SEATS) {
    console.log(`${SEAT_NAMES[seat]}(${state.hands[seat].length}) : ${state.hands[seat].join(" ")}`);
  }
  console.log(`轮到 ${SEAT_NAMES[SEATS[state.turn]]} · 桌面最后一手: ${state.last ? state.last.type : "无"}`);
  if (state.winner) console.log(`结束：${state.winner === "landlord" ? "地主" : "农民"}胜`);
}

const [command, ...rest] = argv.slice(2);
if (command === "deal") {
  printDeal();
} else if (command === "beat") {
  const separator = rest.indexOf("--");
  const tokens = (list) => list.flatMap((item) => item.trim().split(/\s+/u)).filter((item) => item.length > 0);
  const last = parsePlay(tokens(rest.slice(0, separator < 0 ? 0 : separator)));
  const next = parsePlay(tokens(rest.slice(separator < 0 ? 0 : separator + 1)));
  if (separator < 0 || !next) {
    console.log("用法: node manager.mjs beat <上一手牌...> -- <这一手牌...>");
    process.exitCode = 1;
  } else {
    console.log(canBeat(next, last) ? "能压过" : "压不过");
  }
} else if (command === "replay") {
  const events = rest.flatMap((item) => item.split("|")).map((item) => item.trim()).filter((item) => item.length > 0);
  let state = initialState();
  for (const event of events) {
    const next = applyEvent(state, event);
    console.log(`${next.error ? "✗" : "✓"} ${event}${next.error ? ` — ${next.error}` : ""}`);
    state = next;
    if (state.winner) break;
  }
  printState(state);
} else {
  console.log("用法: node yule/doudizhu/manager.mjs deal | beat <上一手...> -- <这一手...> | replay '0:♣4|2:♣5|0:♣7|1:♣8'");
}
