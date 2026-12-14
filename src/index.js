import { DurableObject } from "cloudflare:workers";

const SUITS = ["spade", "heart", "club", "diamond"];
const RANK_LABEL = { 2:"2",3:"3",4:"4",5:"5",6:"6",7:"7",8:"8",9:"9",10:"10",11:"J",12:"Q",13:"K",14:"A",16:"小王",17:"大王" };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Guandan WebSocket Server Running. Connect via wss://<host>/room/<roomId>", {
        status: 200,
        headers: { "Access-Control-Allow-Origin": "*" }
      });
    }
    const parts = url.pathname.split("/").filter(Boolean);
    const roomId = (parts[0] === "room" && parts[1]) ? parts[1].slice(0, 24) : "default";
    const id = env.GUANDAN_ROOM.idFromName(roomId);
    const stub = env.GUANDAN_ROOM.get(id);
    return stub.fetch(request);
  }
};

export class GuandanRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sessions = new Map(); // ws -> { token, seat }
    this.seats = [null, null, null, null]; // { token, name, isAI, online }
    this.teamLevels = [2, 2];
    this.activeTeam = 0;
    this.levelRank = 2;
    this.phase = "lobby"; // lobby | tribute_give | tribute_return | play | over
    this.hands = [[], [], [], []];
    this.plays = [null, null, null, null];
    this.finishOrder = [];
    this.currentPlayer = 0;
    this.lastPlay = null;
    this.passCount = 0;
    this.tributeCtx = null;
    this.receivedTributeIds = [new Set(), new Set(), new Set(), new Set()];
    this.aiTimer = null;
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    this.sessions.set(server, { token: null, seat: -1 });

    server.addEventListener("message", (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        this.onMessage(server, msg);
      } catch (e) {
        this.send(server, { type: "error", message: "消息格式错误" });
      }
    });

    server.addEventListener("close", () => {
      const info = this.sessions.get(server);
      this.sessions.delete(server);
      if (info && info.seat !== -1 && this.seats[info.seat]) {
        this.seats[info.seat].online = false;
        this.broadcastState();
      }
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  send(ws, obj) {
    try { ws.send(JSON.stringify(obj)); } catch {}
  }

  broadcastToast(message) {
    for (const ws of this.sessions.keys()) this.send(ws, { type: "toast", message });
  }

  broadcastState() {
    for (const [ws, info] of this.sessions.entries()) {
      const mySeat = info.seat;
      this.send(ws, {
        type: "state",
        mySeat,
        phase: this.phase,
        teamLevels: this.teamLevels,
        activeTeam: this.activeTeam,
        levelRank: this.levelRank,
        currentPlayer: this.currentPlayer,
        finishOrder: this.finishOrder,
        lastPlay: this.lastPlay ? { player: this.lastPlay.player, eval: this.lastPlay.eval } : null,
        plays: this.plays,
        myHand: mySeat !== -1 ? this.hands[mySeat] : [],
        receivedTributeIds: mySeat !== -1 ? [...this.receivedTributeIds[mySeat]] : [],
        tributePending: this.getTributePromptFor(mySeat),
        seats: this.seats.map((s, idx) => s ? {
          name: s.name, isAI: s.isAI, online: s.online, count: this.hands[idx].length
        } : null)
      });
    }
  }

  getTributePromptFor(seat) {
    if (seat === -1 || !this.tributeCtx) return null;
    if (this.phase === "tribute_give" && this.tributeCtx.pendingGivers.includes(seat)) {
      return { mode: "give" };
    }
    if (this.phase === "tribute_return") {
      const item = this.tributeCtx.tCards.find(t => t.to === seat && !t.returned);
      if (item) return { mode: "return", from: item.from, card: item.card };
    }
    return null;
  }

  onMessage(ws, msg) {
    const info = this.sessions.get(ws);
    if (!info) return;

    if (msg.type === "join") {
      const token = String(msg.token || Math.random().toString(36).slice(2));
      const name = String(msg.name || "玩家").slice(0, 12);
      info.token = token;

      // Reconnect check
      let seatIdx = this.seats.findIndex(s => s && s.token === token && !s.isAI);
      if (seatIdx !== -1) {
        this.seats[seatIdx].online = true;
        this.seats[seatIdx].name = name;
        info.seat = seatIdx;
      } else if (this.phase === "lobby") {
        seatIdx = this.seats.findIndex(s => s === null);
        if (seatIdx !== -1) {
          this.seats[seatIdx] = { token, name, isAI: false, online: true };
          info.seat = seatIdx;
        }
      }
      this.broadcastState();
      return;
    }

    if (msg.type === "add_ai" && this.phase === "lobby") {
      const names = ["南风AI", "西风AI", "北风AI", "东风AI"];
      for (let i = 0; i < 4; i++) {
        if (!this.seats[i]) this.seats[i] = { token: `ai_${i}`, name: names[i], isAI: true, online: true };
      }
      this.broadcastToast("已用 AI 补满空位！");
      this.broadcastState();
      return;
    }

    if (msg.type === "clear_ai" && this.phase === "lobby") {
      for (let i = 0; i < 4; i++) {
        if (this.seats[i]?.isAI) this.seats[i] = null;
      }
      this.broadcastState();
      return;
    }

    if (msg.type === "sit" && this.phase === "lobby") {
      const target = Number(msg.seat);
      if (target < 0 || target > 3) return;
      if (this.seats[target] && !this.seats[target].isAI) return;
      const oldSeat = info.seat;
      const myData = oldSeat !== -1 ? this.seats[oldSeat] : { token: info.token, name: "玩家", isAI: false, online: true };
      if (oldSeat !== -1) this.seats[oldSeat] = this.seats[target] || null;
      this.seats[target] = myData;
      info.seat = target;
      this.broadcastState();
      return;
    }

    if (msg.type === "start") {
      if (this.seats.some(s => s === null)) {
        this.send(ws, { type: "error", message: "需要 4 人（或补齐 AI）才能开局！" });
        return;
      }
      if (this.phase === "lobby" || this.phase === "over") {
        if (this.phase === "lobby") { this.teamLevels = [2, 2]; this.activeTeam = 0; }
        this.startRound(this.phase === "over" ? [...this.finishOrder] : null);
      }
      return;
    }

    const seat = info.seat;
    if (seat === -1) return;

    if (msg.type === "tribute_give" && this.phase === "tribute_give") {
      this.handleTributeGive(seat, msg.cardId, ws);
      return;
    }

    if (msg.type === "tribute_return" && this.phase === "tribute_return") {
      this.handleTributeReturn(seat, msg.cardId, Boolean(msg.auto), ws);
      return;
    }

    if (msg.type === "play" && this.phase === "play" && this.currentPlayer === seat) {
      const idSet = new Set(Array.isArray(msg.cardIds) ? msg.cardIds : []);
      const cards = this.hands[seat].filter(c => idSet.has(c.id));
      if (cards.length !== idSet.size || cards.length === 0) {
        this.send(ws, { type: "error", message: "选牌无效！" });
        return;
      }
      const ev = this.evaluateHand(cards);
      if (!ev) { this.send(ws, { type: "error", message: "不合法的牌型！" }); return; }
      if (this.lastPlay && !this.canBeat(ev, this.lastPlay.eval)) {
        this.send(ws, { type: "error", message: "出牌必须大于上家！" }); return;
      }
      this.executePlay(seat, cards, ev);
      return;
    }

    if (msg.type === "pass" && this.phase === "play" && this.currentPlayer === seat && this.lastPlay) {
      this.executePass(seat);
    }
  }

  // --- Guandan Rules Engine ---
  isWild(c) { return c.suit === "heart" && c.rank === this.levelRank; }
  cardPower(rank) { return rank >= 16 ? rank : (rank === this.levelRank ? 15 : rank); }

  buildDeck() {
    const deck = []; let id = 1;
    for (let d = 0; d < 2; d++) {
      for (const s of SUITS) for (let r = 2; r <= 14; r++) deck.push({ id: id++, suit: s, rank: r });
      deck.push({ id: id++, suit: "joker", rank: 16 });
      deck.push({ id: id++, suit: "joker", rank: 17 });
    }
    for (let i = deck.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    return deck;
  }

  startRound(prevFinish) {
    clearTimeout(this.aiTimer);
    this.levelRank = this.teamLevels[this.activeTeam];
    this.hands = [[], [], [], []];
    this.plays = [null, null, null, null];
    this.finishOrder = [];
    this.lastPlay = null;
    this.passCount = 0;
    this.tributeCtx = null;
    this.receivedTributeIds = [new Set(), new Set(), new Set(), new Set()];

    const deck = this.buildDeck();
    deck.forEach((c, i) => this.hands[i % 4].push(c));
    for (let p = 0; p < 4; p++) {
      this.hands[p].sort((a, b) => this.cardPower(b.rank) - this.cardPower(a.rank));
    }

    if (prevFinish && prevFinish.length === 4) {
      const [first, second, third, fourth] = prevFinish;
      const isDouble = (first % 2) === (second % 2);
      const losers = isDouble ? [third, fourth] : [fourth];
      const winners = isDouble ? [first, second] : [first];
      const bigJokers = losers.reduce((acc, p) => acc + this.hands[p].filter(c => c.rank === 17).length, 0);

      if (bigJokers >= 2) {
        this.broadcastToast("抗贡！败方持有双大王，本局免于进贡！");
        this.currentPlayer = first;
        this.phase = "play";
        this.broadcastState();
        this.scheduleAI();
        return;
      }

      this.tributeCtx = { losers, winners, pendingGivers: [], tCards: [], starter: first };
      losers.forEach(p => {
        if (this.seats[p].isAI) {
          const maxC = this.hands[p].filter(c => !this.isWild(c)).sort((a,b) => this.cardPower(b.rank) - this.cardPower(a.rank))[0];
          this.tributeCtx.tCards.push({ from: p, card: maxC, returned: false });
        } else {
          this.tributeCtx.pendingGivers.push(p);
        }
      });

      if (this.tributeCtx.pendingGivers.length > 0) {
        this.phase = "tribute_give";
        this.broadcastState();
        return;
      }
      this.finalizeTributeGive();
      return;
    }

    this.currentPlayer = 0;
    this.phase = "play";
    this.broadcastState();
    this.scheduleAI();
  }

  handleTributeGive(seat, cardId, ws) {
    if (!this.tributeCtx.pendingGivers.includes(seat)) return;
    const nonWild = this.hands[seat].filter(c => !this.isWild(c)).sort((a,b) => this.cardPower(b.rank) - this.cardPower(a.rank));
    const maxPwr = this.cardPower(nonWild[0].rank);
    const picked = this.hands[seat].find(c => c.id === cardId);
    if (!picked || this.isWild(picked) || this.cardPower(picked.rank) !== maxPwr) {
      this.send(ws, { type: "error", message: "必须进贡手中最大的非逢人配牌！" });
      return;
    }
    this.tributeCtx.pendingGivers = this.tributeCtx.pendingGivers.filter(p => p !== seat);
    this.tributeCtx.tCards.push({ from: seat, card: picked, returned: false });
    if (this.tributeCtx.pendingGivers.length === 0) this.finalizeTributeGive();
    else this.broadcastState();
  }

  finalizeTributeGive() {
    const { tCards, winners } = this.tributeCtx;
    tCards.sort((a, b) => this.cardPower(b.card.rank) - this.cardPower(a.card.rank));
    this.tributeCtx.starter = tCards[0].from;

    tCards.forEach((t, idx) => {
      const receiver = winners[idx] !== undefined ? winners[idx] : winners[0];
      t.to = receiver;
      this.hands[t.from] = this.hands[t.from].filter(c => c.id !== t.card.id);
      this.hands[receiver].push(t.card);
      this.receivedTributeIds[receiver].add(t.card.id);

      if (this.seats[receiver].isAI) {
        const retPool = this.hands[receiver].filter(c => !this.isWild(c) && c.rank <= 10).sort((a,b) => a.rank - b.rank);
        const retCard = retPool[0] || this.hands[receiver].filter(c => !this.isWild(c)).sort((a,b) => a.rank - b.rank)[0];
        this.applyReturnCard(t, retCard);
      }
    });

    if (tCards.some(t => !t.returned)) {
      this.phase = "tribute_return";
      this.broadcastState();
      return;
    }
    this.beginPlayAfterTribute();
  }

  handleTributeReturn(seat, cardId, auto, ws) {
    const item = this.tributeCtx.tCards.find(t => t.to === seat && !t.returned);
    if (!item) return;
    const retPool = this.hands[seat].filter(c => !this.isWild(c) && c.rank <= 10).sort((a,b) => a.rank - b.rank);
    const fallback = this.hands[seat].filter(c => !this.isWild(c)).sort((a,b) => a.rank - b.rank);
    let retCard = null;
    if (auto) retCard = retPool[0] || fallback[0];
    else {
      const c = this.hands[seat].find(x => x.id === cardId);
      if (!c || this.isWild(c) || (retPool.length > 0 && c.rank > 10)) {
        this.send(ws, { type: "error", message: "请选择一张点数 ≤10 的非逢人配牌还贡！" });
        return;
      }
      retCard = c;
    }
    this.applyReturnCard(item, retCard);
    if (this.tributeCtx.tCards.every(t => t.returned)) this.beginPlayAfterTribute();
    else this.broadcastState();
  }

  applyReturnCard(t, retCard) {
    t.returned = true;
    t.retCard = retCard;
    this.hands[t.to] = this.hands[t.to].filter(c => c.id !== retCard.id);
    this.hands[t.from].push(retCard);
    this.receivedTributeIds[t.from].add(retCard.id);
    this.broadcastToast(`${this.seats[t.from].name} 进贡 ${this.fmt(t.card)} → ${this.seats[t.to].name} 还贡 ${this.fmt(retCard)}`);
  }

  beginPlayAfterTribute() {
    for (let p = 0; p < 4; p++) {
      this.hands[p].sort((a, b) => this.cardPower(b.rank) - this.cardPower(a.rank));
    }
    this.currentPlayer = this.tributeCtx.starter;
    this.tributeCtx = null;
    this.phase = "play";
    this.broadcastState();
    this.scheduleAI();
  }

  fmt(c) { return c.rank >= 16 ? RANK_LABEL[c.rank] : `${c.suit[0].toUpperCase()}${RANK_LABEL[c.rank]}`; }

  executePlay(p, cards, ev) {
    const ids = new Set(cards.map(c => c.id));
    this.hands[p] = this.hands[p].filter(c => !ids.has(c.id));
    this.plays[p] = cards;
    this.lastPlay = { player: p, eval: ev, cards };
    this.passCount = 0;

    if (this.hands[p].length === 0) {
      this.finishOrder.push(p);
      this.broadcastToast(`${this.seats[p].name} 出完手牌（第 ${this.finishOrder.length} 名）！`);
      if (this.checkRoundOver()) return;
    }
    this.advanceTurn();
  }

  executePass(p) {
    this.plays[p] = "PASS";
    this.passCount++;
    this.advanceTurn();
  }

  advanceTurn() {
    let next = (this.currentPlayer + 1) % 4;
    while (this.hands[next].length === 0) next = (next + 1) % 4;
    const activeCount = this.hands.filter(h => h.length > 0).length;

    if (this.lastPlay && (next === this.lastPlay.player || this.passCount >= activeCount - (this.hands[this.lastPlay.player].length > 0 ? 1 : 0))) {
      let winner = this.lastPlay.player;
      if (this.hands[winner].length === 0) {
        const partner = (winner + 2) % 4;
        winner = this.hands[partner].length > 0 ? partner : next;
        if (winner === partner) this.broadcastToast(`${this.seats[partner].name} 接风！`);
      }
      this.lastPlay = null;
      this.passCount = 0;
      this.plays = [null, null, null, null];
      this.currentPlayer = winner;
    } else {
      this.currentPlayer = next;
    }
    this.broadcastState();
    this.scheduleAI();
  }

  checkRoundOver() {
    const rem = [0,1,2,3].filter(p => this.hands[p].length > 0);
    if (rem.length <= 1 || (this.finishOrder.length === 2 && (this.finishOrder[0] % 2) === (this.finishOrder[1] % 2))) {
      for (const p of rem) this.finishOrder.push(p);
      this.phase = "over";
      const [first, second, third] = this.finishOrder;
      const winTeam = first % 2;
      const isDouble = (first % 2) === (second % 2);
      const isSingle = (first % 2) === (third % 2);
      const up = isDouble ? 3 : (isSingle ? 2 : 1);
      this.teamLevels[winTeam] = Math.min(14, this.teamLevels[winTeam] + up);
      this.activeTeam = winTeam;
      this.broadcastToast(`本局结束！${winTeam===0?"南北方":"东西方"} +${up} 级，下局打 ${RANK_LABEL[this.teamLevels[winTeam]]}`);
      this.broadcastState();
      return true;
    }
    return false;
  }

  scheduleAI() {
    clearTimeout(this.aiTimer);
    if (this.phase !== "play") return;
    if (this.seats[this.currentPlayer]?.isAI) {
      this.aiTimer = setTimeout(() => this.runAITurn(), 650);
    }
  }

  runAITurn() {
    if (this.phase !== "play" || !this.seats[this.currentPlayer]?.isAI) return;
    const p = this.currentPlayer;
    const hand = this.hands[p];
    const combos = this.decomposeHand(hand);

    if (!this.lastPlay) {
      const allEv = this.evaluateHand(hand);
      if (allEv) { this.executePlay(p, [...hand], allEv); return; }
      const nonBomb = combos.filter(c => c.eval.tier === 0 && !(c.cards.length === 1 && this.isWild(c.cards[0])));
      const pool = nonBomb.length ? nonBomb : combos;
      const scoreLead = (o) => {
        const t = o.eval.type;
        const bonus = (t === "plate" || t === "tube" || t === "straight" || t === "fullhouse") ? 4.5
                    : (t === "triple" ? 3.5 : (t === "pair" ? 2.5 : 0));
        return o.eval.tier * 100 + o.eval.power - bonus;
      };
      pool.sort((a, b) => scoreLead(a) - scoreLead(b));
      this.executePlay(p, pool[0].cards, pool[0].eval);
      return;
    }

    const partner = (p + 2) % 4;
    if (this.lastPlay.player === partner && this.lastPlay.eval.power >= 10) {
      this.executePass(p); return;
    }
    const opts = this.findBeatingPlays(hand, this.lastPlay.eval);
    if (!opts.length) { this.executePass(p); return; }

    const bombIds = new Set(combos.filter(c => c.eval.tier >= 4).flatMap(c => c.cards.map(x => x.id)));
    const nonBomb = opts.filter(o => o.eval.tier === 0 && !o.cards.some(c => bombIds.has(c.id)));
    if (nonBomb.length) {
      if (this.lastPlay.player === partner && nonBomb[0].eval.power > 12) { this.executePass(p); return; }
      this.executePlay(p, nonBomb[0].cards, nonBomb[0].eval);
    } else {
      const oppClose = this.hands[(p + 1) % 4].length <= 8 || this.hands[(p + 3) % 4].length <= 8;
      const bombOpts = opts.filter(o => o.eval.tier > 0);
      if (this.lastPlay.player !== partner && bombOpts.length && (oppClose || hand.length <= 7)) {
        this.executePlay(p, bombOpts[0].cards, bombOpts[0].eval);
      } else {
        this.executePass(p);
      }
    }
  }

  // --- Shared Hand Evaluator & Decomposition ---
  evaluateHand(cards) {
    const n = cards.length;
    if (!n) return null;
    const wilds = cards.filter(c => this.isWild(c));
    const normals = cards.filter(c => !this.isWild(c));
    const wCount = wilds.length;

    if (n === 4 && normals.every(c => c.rank >= 16) && wCount === 0) return { type: "kingbomb", tier: 100, power: 999, label: "天王炸" };
    if (n === 1) return { type: "single", tier: 0, power: this.cardPower(cards[0].rank), label: "单张" };
    if (n === 2) {
      if (normals.length === 0) return { type: "pair", tier: 0, power: 15, label: "对子" };
      if (normals.length === 1) return normals[0].rank >= 16 ? null : { type: "pair", tier: 0, power: this.cardPower(normals[0].rank), label: "对子" };
      return normals[0].rank === normals[1].rank ? { type: "pair", tier: 0, power: this.cardPower(normals[0].rank), label: "对子" } : null;
    }
    if (n === 3) {
      if (normals.some(c => c.rank >= 16)) return null;
      if (normals.length === 0) return { type: "triple", tier: 0, power: 15, label: "三张" };
      return normals.every(c => c.rank === normals[0].rank) ? { type: "triple", tier: 0, power: this.cardPower(normals[0].rank), label: "三张" } : null;
    }
    if (n >= 4 && n <= 8 && !normals.some(c => c.rank >= 16)) {
      if (normals.length === 0 || normals.every(c => c.rank === normals[0].rank)) {
        const r = normals.length ? normals[0].rank : this.levelRank;
        return { type: "bomb", tier: n, power: this.cardPower(r), label: `${n}张炸弹` };
      }
    }
    if (n === 5 && !normals.some(c => c.rank >= 16)) {
      const sameSuit = normals.length === 0 || normals.every(c => c.suit === normals[0].suit);
      const seqVal = this.findStraightHigh(normals, wCount, 5, 1);
      if (seqVal !== -1) return sameSuit ? { type: "sf", tier: 5.5, power: seqVal, label: "同花顺" } : { type: "straight", tier: 0, power: seqVal, label: "顺子" };
    }
    if (n === 5) {
      const fh = this.findFullHousePower(normals, wCount);
      if (fh !== -1) return { type: "fullhouse", tier: 0, power: fh, label: "三带二" };
    }
    if (n === 6 && !normals.some(c => c.rank >= 16)) {
      const tH = this.findStraightHigh(normals, wCount, 3, 2);
      if (tH !== -1) return { type: "tube", tier: 0, power: tH, label: "连对" };
      const pH = this.findStraightHigh(normals, wCount, 2, 3);
      if (pH !== -1) return { type: "plate", tier: 0, power: pH, label: "钢板" };
    }
    return null;
  }

  findStraightHigh(normals, wCount, seqLen, mult) {
    for (let high = 14; high >= seqLen; high--) {
      const needed = []; for (let k = 0; k < seqLen; k++) needed.push(high - k);
      const counts = {}; let ok = true;
      for (const c of normals) {
        let r = c.rank; if (r === 14 && high <= 5) r = 1;
        if (!needed.includes(r)) { ok = false; break; }
        counts[r] = (counts[r] || 0) + 1;
        if (counts[r] > mult) { ok = false; break; }
      }
      if (!ok) continue;
      let usedW = 0; for (const r of needed) usedW += (mult - (counts[r] || 0));
      if (usedW === wCount) return high;
    }
    return -1;
  }

  findFullHousePower(normals, wCount) {
    const rc = {}; normals.forEach(c => rc[c.rank] = (rc[c.rank] || 0) + 1);
    const keys = Object.keys(rc).map(Number);
    if (keys.length > 2) return -1;
    const cands = keys.filter(k => k < 16);
    if (wCount > 0 && !cands.includes(this.levelRank)) cands.push(this.levelRank);
    cands.sort((a, b) => this.cardPower(b) - this.cardPower(a));
    for (const tr of cands) {
      const haveT = rc[tr] || 0; if (haveT > 3) continue;
      const needT = 3 - haveT; if (needT > wCount) continue;
      const remW = wCount - needT, others = keys.filter(k => k !== tr);
      if (others.length === 0 && remW === 2) return this.cardPower(tr);
      if (others.length === 1 && rc[others[0]] <= 2 && 2 - rc[others[0]] === remW) return this.cardPower(tr);
    }
    return -1;
  }

  canBeat(ev, target) {
    if (!ev) return false;
    if (!target) return true;
    if (ev.tier > 0) {
      if (target.tier === 0) return true;
      if (ev.tier !== target.tier) return ev.tier > target.tier;
      return ev.power > target.power;
    }
    return target.tier === 0 && ev.type === target.type && ev.power > target.power;
  }

  findBeatingPlays(hand, targetEval) {
    const results = [], seen = new Set();
    const add = (cards) => {
      const ev = this.evaluateHand(cards);
      if (ev && this.canBeat(ev, targetEval)) {
        const key = cards.map(c => c.id).sort((a,b)=>a-b).join(",");
        if (!seen.has(key)) { seen.add(key); results.push({ cards, eval: ev }); }
      }
    };
    const wilds = hand.filter(c => this.isWild(c)), normals = hand.filter(c => !this.isWild(c));
    const byRank = {}; normals.forEach(c => (byRank[c.rank] ||= []).push(c));

    if (!targetEval || targetEval.type === "single") hand.forEach(c => add([c]));
    if (!targetEval || targetEval.type === "pair") {
      for (const r in byRank) {
        if (byRank[r].length >= 2) add(byRank[r].slice(0, 2));
        else if (byRank[r].length === 1 && wilds.length >= 1 && r < 16) add([byRank[r][0], wilds[0]]);
      }
      if (wilds.length >= 2) add(wilds.slice(0, 2));
    }
    if (!targetEval || targetEval.type === "triple") {
      for (const r in byRank) if (r < 16 && byRank[r].length + wilds.length >= 3) add([...byRank[r].slice(0,3), ...wilds.slice(0, Math.max(0, 3 - byRank[r].length))]);
    }
    if (!targetEval || targetEval.type === "fullhouse") {
      const pairs = [];
      for (const r in byRank) if (byRank[r].length >= 2) pairs.push({ cards: byRank[r].slice(0,2), isT: byRank[r].length >= 3, pwr: this.cardPower(Number(r)) });
      pairs.sort((a,b) => (a.isT - b.isT) || (a.pwr - b.pwr));
      for (const r in byRank) {
        if (r >= 16) continue;
        if (byRank[r].length >= 3) pairs.forEach(p => { if (p.cards[0].rank !== Number(r)) add([...byRank[r].slice(0,3), ...p.cards]); });
        else if (byRank[r].length === 2 && wilds.length >= 1) pairs.forEach(p => { if (p.cards[0].rank !== Number(r)) add([...byRank[r].slice(0,2), wilds[0], ...p.cards]); });
      }
    }
    if (!targetEval || targetEval.type === "straight") {
      for (let h = 5; h <= 14; h++) {
        const chosen = []; let miss = 0;
        for (const v of [h-4,h-3,h-2,h-1,h]) {
          const r = v === 1 ? 14 : v;
          if (byRank[r]?.length) chosen.push(byRank[r][0]); else miss++;
        }
        if (miss <= wilds.length && chosen.length + miss === 5) add([...chosen, ...wilds.slice(0, miss)]);
      }
    }
    if (!targetEval || targetEval.type === "tube") {
      for (let h = 4; h <= 14; h++) {
        const chosen = []; let miss = 0;
        for (const v of [h-2,h-1,h]) {
          const r = v === 1 ? 14 : v, av = byRank[r]?.length || 0, tk = Math.min(2, av);
          for (let k=0; k<tk; k++) chosen.push(byRank[r][k]);
          miss += (2 - tk);
        }
        if (miss <= wilds.length && chosen.length + miss === 6) add([...chosen, ...wilds.slice(0, miss)]);
      }
    }
    if (!targetEval || targetEval.type === "plate") {
      for (let h = 3; h <= 14; h++) {
        const chosen = []; let miss = 0;
        for (const v of [h-1,h]) {
          const r = v === 1 ? 14 : v, av = byRank[r]?.length || 0, tk = Math.min(3, av);
          for (let k=0; k<tk; k++) chosen.push(byRank[r][k]);
          miss += (3 - tk);
        }
        if (miss <= wilds.length && chosen.length + miss === 6) add([...chosen, ...wilds.slice(0, miss)]);
      }
    }
    for (const r in byRank) {
      if (r >= 16) continue;
      for (let sz = 4; sz <= byRank[r].length + wilds.length; sz++) {
        const nw = Math.max(0, sz - byRank[r].length);
        if (nw <= wilds.length) add([...byRank[r].slice(0, sz - nw), ...wilds.slice(0, nw)]);
      }
    }
    const jokers = hand.filter(c => c.rank >= 16);
    if (jokers.length === 4) add(jokers);
    results.sort((a,b) => a.eval.tier - b.eval.tier || a.eval.power - b.eval.power);
    return results;
  }

  decomposeHand(hand) {
    let rem = [...hand];
    const take = (cards) => { const ids = new Set(cards.map(c=>c.id)); rem = rem.filter(c=>!ids.has(c.id)); };
    const combos = [];
    const jokers = rem.filter(c => c.rank >= 16);
    if (jokers.length === 4) { take(jokers); combos.push({ cards: jokers, eval: this.evaluateHand(jokers) }); }
    const byR = {}; rem.filter(c => !this.isWild(c) && c.rank < 16).forEach(c => (byR[c.rank] ||= []).push(c));
    for (const r in byR) if (byR[r].length >= 4) { take(byR[r]); combos.push({ cards: byR[r], eval: this.evaluateHand(byR[r]) }); }

    for (let h = 14; h >= 3; h--) {
      const r1 = h-1===1?14:h-1, r2 = h;
      const c1 = rem.filter(c=>!this.isWild(c)&&c.rank===r1), c2 = rem.filter(c=>!this.isWild(c)&&c.rank===r2);
      if (c1.length === 3 && c2.length === 3) { const cs = [...c1,...c2]; take(cs); combos.push({ cards: cs, eval: this.evaluateHand(cs) }); }
    }
    for (let h = 14; h >= 4; h--) {
      const gs = [h-2,h-1,h].map(v => rem.filter(c=>!this.isWild(c)&&c.rank===(v===1?14:v)));
      if (gs.every(g => g.length >= 2 && g.length <= 3)) { const cs = gs.flatMap(g=>g.slice(0,2)); take(cs); combos.push({ cards: cs, eval: this.evaluateHand(cs) }); }
    }
    for (let h = 14; h >= 5; h--) {
      const gs = [h-4,h-3,h-2,h-1,h].map(v => rem.filter(c=>!this.isWild(c)&&c.rank===(v===1?14:v)));
      if (gs.every(g=>g.length>=1) && gs.filter(g=>g.length===3).length===0) { const cs = gs.map(g=>g[0]); take(cs); combos.push({ cards: cs, eval: this.evaluateHand(cs) }); }
    }
    const triples = [], pairs = [], singles = [], rByR = {};
    rem.filter(c=>!this.isWild(c)).forEach(c => (rByR[c.rank] ||= []).push(c));
    Object.keys(rByR).map(Number).sort((a,b)=>this.cardPower(a)-this.cardPower(b)).forEach(r => {
      if (rByR[r].length === 3) triples.push(rByR[r]);
      else if (rByR[r].length === 2) pairs.push(rByR[r]);
      else if (rByR[r].length === 1) singles.push(rByR[r][0]);
    });
    while (triples.length && pairs.length && this.cardPower(pairs[0][0].rank) <= 12) {
      const cs = [...triples.shift(), ...pairs.shift()]; combos.push({ cards: cs, eval: this.evaluateHand(cs) });
    }
    triples.forEach(t => combos.push({ cards: t, eval: this.evaluateHand(t) }));
    pairs.forEach(p => combos.push({ cards: p, eval: this.evaluateHand(p) }));
    singles.forEach(s => combos.push({ cards: [s], eval: this.evaluateHand([s]) }));
    rem.filter(c=>this.isWild(c)).forEach(w => combos.push({ cards: [w], eval: this.evaluateHand([w]) }));
    return combos;
  }
}
