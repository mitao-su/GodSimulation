import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { applyEvent, initialState } from "../yule/doudizhu/manager.mjs";

interface Card {
  readonly rank: number;
  readonly suit: number;
}
interface Play {
  readonly type: string;
  readonly rank: number;
  readonly len: number;
  readonly cards: readonly Card[];
}
interface DeckApi {
  shuffled(seed: number): Card[];
  parse(cards: readonly Card[]): Play | null;
  beats(play: Play, current: Play | null): boolean;
  candidates(hand: readonly Card[]): Play[];
  bestPlay(hand: readonly Card[], current: Play | null): Play | null;
  cardName(card: Card): string;
  SEED: number;
  NAMES: readonly string[];
  start(): void;
  bot(): void;
  pass(who: number): void;
  commit(who: number, play: Play): void;
  hands(): readonly (readonly Card[])[];
  state(): { turn: number; lastPlay: Play | null; over: boolean };
  YOU: number;
}

const root = resolve(import.meta.dirname, "..");
const html = readFileSync(resolve(root, "yule", "doudizhu", "doudizhu.html"), "utf8");
const script = html.split("<script>")[1]?.split("</script>")[0] ?? "";
const js = script.replace(/\nstart\(\);\s*$/u, "\n");
const element = () => ({
  innerHTML: "",
  textContent: "",
  disabled: false,
  value: "",
  appendChild() {},
  scrollTop: 0,
  scrollHeight: 0,
  className: "",
  style: {},
  onclick: null,
});
const api = new Function(
  "document",
  "setTimeout",
  `${js}; return {shuffled,parse,beats,candidates,bestPlay,cardName,SEED,NAMES,start,bot,pass,commit,
    hands:()=>hands,state:()=>({turn,lastPlay,over}),YOU};`,
)({ getElementById: element, createElement: element }, () => 0) as DeckApi;

function cardsFromNames(text: string): Card[] {
  const ranks: Record<string, number> = {
    J: 11, Q: 12, K: 13, A: 14, 2: 15, 小王: 16, 大王: 17,
  };
  return text.split(/\s+/u).filter(Boolean).map((name) => {
    const raw = name.replace(/^[♠♥♣♦]/u, "");
    return { rank: ranks[raw] ?? Number(raw), suit: ["♠", "♥", "♣", "♦"].indexOf(name[0]) };
  });
}

describe("yule 可玩页冒烟", () => {
  it("入库页面存在且种子 629 发牌确定", () => {
    expect(script.length).toBeGreaterThan(100);
    expect(api.SEED).toBe(629);
    expect(api.NAMES).toHaveLength(3);
    const first = api.shuffled(629).map(api.cardName).join(" ");
    const second = api.shuffled(629).map(api.cardName).join(" ");
    expect(first).toBe(second);
    expect(api.shuffled(629)).toHaveLength(54);
    expect(first.split(" ").slice(51).join(" ")).toBe("♣4 大王 ♣2");

    const dealt: Card[][] = [[], [], []];
    const deck = api.shuffled(629);
    for (let i = 0; i < 51; i += 1) dealt[i % 3].push(deck[i]);
    for (const card of deck.slice(51)) dealt[0].push(card);
    expect(dealt.map((hand) => hand.length)).toEqual([20, 17, 17]);
  });

  it.each([
    ["♠3", "single"],
    ["♠3 ♥3", "pair"],
    ["♠3 ♥3 ♣3", "triple"],
    ["♠3 ♥4 ♣5 ♦6 ♠7", "straight"],
    ["♠3 ♥3 ♣3 ♦3", "bomb"],
    ["小王 大王", "rocket"],
  ])("解析 %s 为 %s", (text, type) => {
    expect(api.parse(cardsFromNames(text))?.type).toBe(type);
  });

  it("同种子整局能在有限步内结束", () => {
    api.start();
    let steps = 0;
    while (!api.state().over && steps < 500) {
      const state = api.state();
      const who = state.turn;
      if (who === api.YOU) {
        const play = api.bestPlay(api.hands()[who], state.lastPlay);
        if (play) api.commit(who, play);
        else api.pass(who);
      } else {
        api.bot();
      }
      steps += 1;
    }
    expect(api.state().over).toBe(true);
    expect(api.hands().some((hand) => hand.length === 0)).toBe(true);
    expect(api.candidates(api.shuffled(629).slice(0, 17)).length).toBeGreaterThan(0);
  });
});

describe("yule 牌局校验器", () => {
  it("统一数字座位事件序列可重放", () => {
    let state = initialState();
    for (const event of ["0:♣4", "2:♣5", "0:♣7", "1:♣8"]) {
      state = applyEvent(state, event);
      expect(state.error).toBeNull();
    }
    expect(state.events).toHaveLength(4);
    expect(state.last?.type).toBe("single");
  });

  it("同桌连续出牌不能绕过压牌判定", () => {
    let state = applyEvent(initialState(), "0:♣4");
    state = applyEvent(state, "0:♠5");
    expect(state.error).toBe("不能连续出牌，等其他两家 pass 或压牌");
    expect(state.events).toHaveLength(1);
  });
});
