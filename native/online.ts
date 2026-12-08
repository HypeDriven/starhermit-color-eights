import { clipboard, type JsonValue } from "starhermit:engine";
import { connectGame, matchmaking, player, requestSignIn, rooms, serverNow, sessions,
  type GameSocket, type MatchTicket, type Room, type RoomSocket } from "starhermit:platform";
import { storage } from "starhermit:storage";
import * as ui from "starhermit:ui";
import { type Command, type GameEvent, type SessionInstance, type State } from "./classic.ts";
import { tr } from "./i18n.ts";
import { localizedStyle as __l10nStyle } from "./l10n/font.ts";

interface OnlineView {
  type: "color-table";
  mode: "open" | "friends";
  viewer: string;
  state: State;
  events: GameEvent[];
  revision: number;
  commands: Command[];
  deadline: number | null;
  humanDraws: number;
}

type Listeners = {
  state: ((value: State) => void)[];
  events: ((value: GameEvent[]) => void)[];
  error: ((value: unknown) => void)[];
};

class SharedHand implements SessionInstance {
  readonly mode = "online";
  readonly humanId: string;
  state: State;
  humanDraws: number;
  replay: { commands: Command[] };
  private revision: number;
  private deadline: number | null;
  private awaiting = false;
  private readonly handlers: Listeners = { state: [], events: [], error: [] };

  constructor(readonly id: string, private readonly socket: GameSocket, view: OnlineView) {
    this.humanId = view.viewer;
    this.state = view.state;
    this.humanDraws = view.humanDraws;
    this.revision = view.revision;
    this.deadline = view.deadline;
    this.replay = { commands: view.commands };
  }

  get finished(): boolean { return this.state.phase === "finished"; }

  on(type: keyof Listeners, fn: ((value: State) => void) | ((value: GameEvent[]) => void) | ((value: unknown) => void)): this {
    if (type === "state") this.handlers.state.push(fn as (value: State) => void);
    else if (type === "events") this.handlers.events.push(fn as (value: GameEvent[]) => void);
    else this.handlers.error.push(fn as (value: unknown) => void);
    return this;
  }

  accept(view: OnlineView): void {
    if (view.revision < this.revision) return;
    const next = view.revision > this.revision;
    this.awaiting = false;
    this.state = view.state;
    this.humanDraws = view.humanDraws;
    this.replay = { commands: view.commands };
    this.revision = view.revision;
    this.deadline = view.deadline;
    if (next && view.events.length) for (const fn of this.handlers.events) fn(view.events);
    for (const fn of this.handlers.state) fn(this.state);
  }

  fail(reason: string): void {
    this.awaiting = false;
    for (const fn of this.handlers.error) fn({ reason });
    for (const fn of this.handlers.events) fn([{ ev: "invalidAction", player: this.humanId, reason }]);
  }

  dispatch(cmd: Command): { ok: boolean; reason?: string } {
    if (this.finished) return { ok: false, reason: "round-finished" };
    if (this.awaiting || this.socket.state !== "open") return { ok: false, reason: "waiting-for-table" };
    const sent = this.socket.sendCommand({ type: "color-command", revision: this.revision, command: cmd as unknown as JsonValue });
    if (!sent) return { ok: false, reason: "waiting-for-table" };
    this.awaiting = true;
    return { ok: true };
  }

  undo(): { ok: false; reason: string } { return { ok: false, reason: "undo-not-permitted" }; }
  canUndo(): false { return false; }
  hint(): { ok: false; reason: string } { return { ok: false, reason: "hint-not-permitted" }; }
  turnTimeLeft(): number { return this.deadline ? Math.max(0, (this.deadline - (serverNow() ?? Date.now())) / 1000) : 0; }
  snapshot() {
    return { sessionId: this.id, mode: this.mode, humanId: this.humanId, state: "", humanDraws: this.humanDraws,
      replay: null, savedAt: Date.now() };
  }
  pause(): void { /* only the local menu pauses */ }
  resume(): void { /* live authority has no local pause */ }
  isHumanTurn(): boolean {
    const active = this.state.pendingSwapChoice?.player ?? this.state.pendingColorChoice?.player ?? this.state.currentPlayer;
    return !this.finished && !this.awaiting && this.socket.state === "open" && this.state.players[active]?.id === this.humanId;
  }
}

let mount: (hand: SessionInstance) => void = () => {};
let report: (message: string) => void = () => {};
let open = false;
let generation = 0;
let busy = false;
let lobbyNote = "";
let storedId = "";
let joinCode = "";
let room: Room | null = null;
let roomSocket: RoomSocket | null = null;
let game: GameSocket | null = null;
let gameId = "";
let hand: SharedHand | null = null;
let search: MatchTicket | null = null;
let poll: number | null = null;

const house = { stacking: false, drawToMatch: false, swapHands: false, callLast: true, teams: false };

export function initOnline(onSession: typeof mount, onError: typeof report): void {
  mount = onSession;
  report = onError;
}

function errorText(error: unknown): string {
  const detail = error as { message?: string; code?: string } | null;
  if (detail?.code === "server_starting") return tr("The table is starting. Try again in a moment.");
  return detail?.message ?? tr("Could not connect to the card table.");
}

function stopPoll(): void {
  if (poll !== null) clearTimeout(poll);
  poll = null;
}

function closeRoomSocket(): void {
  const previous = roomSocket;
  roomSocket = null;
  previous?.close();
}

function resumeKey(): string { return `online.hand.${player()?.userId ?? "guest"}`; }

export function leaveOnlineHand(): void {
  const previous = game;
  game = null;
  hand = null;
  gameId = "";
  previous?.close();
  closeRoomSocket();
}

export function connectOnline(sessionId: string): void {
  if (!sessionId || !player() || (game && sessionId === gameId && game.state !== "closed")) return;
  leaveOnlineHand();
  gameId = sessionId;
  stopPoll();
  search = null;
  let link: GameSocket;
  try { link = connectGame(sessionId); }
  catch (error) { lobbyNote = errorText(error); report(lobbyNote); return; }
  game = link;
  link.on("open", () => { if (link === game) link.sendCommand({ type: "color-sync" }); });
  link.on("game", value => {
    if (link !== game) return;
    const view = value as unknown as OnlineView;
    if (view?.type !== "color-table" || view.viewer !== player()?.userId) return;
    if (hand) { hand.accept(view); return; }
    hand = new SharedHand(sessionId, link, view);
    storedId = sessionId;
    try { storage.setJson(resumeKey(), storedId); } catch { /* a match does not depend on local storage */ }
    open = false;
    mount(hand);
  });
  link.on("error", message => {
    if (game !== link) return;
    if (hand) hand.fail(message);
    else { lobbyNote = tr("Could not connect to the card table."); report(lobbyNote); }
  });
  link.on("stopped", reason => {
    if (game !== link || reason === "ended" && hand?.finished) return;
    report(tr("The connection closed. Rejoin from Online tables."));
  });
}

function adoptRoom(next: Room, followStart: boolean): void {
  room = next;
  if (next.gameSessionId) {
    if (open && followStart) connectOnline(next.gameSessionId);
    return;
  }
  if (roomSocket) return;
  const socket = rooms.connect(next.id);
  roomSocket = socket;
  socket.on("roster", update => {
    if (roomSocket === socket) adoptRoom(update, followStart);
  });
}

export function openOnlineLobby(): void {
  open = true;
  lobbyNote = "";
  busy = false;
  const version = ++generation;
  if (!player()) return;
  storedId = "";
  try {
    const saved = storage.getJson(resumeKey());
    if (typeof saved === "string") storedId = saved;
  } catch { /* storage is optional */ }
  if (storedId) {
    const previous = storedId;
    void sessions.get(previous).then(session => {
      if (version === generation && storedId === previous && session?.status !== "active") storedId = "";
    }, () => {});
  }
  void rooms.mine().then(current => {
    if (open && version === generation && current && (current.metadata as { colorEights?: boolean } | null)?.colorEights) {
      adoptRoom(current, !current.gameSessionId);
    }
  }, () => {});
}

export function closeOnlineLobby(): void {
  open = false;
  generation++;
  closeRoomSocket();
  room = null;
  stopPoll();
  if (search?.status === "queued") void matchmaking.cancel().catch(() => {});
  search = null;
}

function run(task: (current: () => boolean) => Promise<void>): void {
  if (busy) return;
  busy = true;
  lobbyNote = "";
  const version = generation;
  const current = (): boolean => open && version === generation;
  void task(current).catch(error => { if (current()) lobbyNote = errorText(error); })
    .finally(() => { if (current()) busy = false; });
}

function checkTicket(next: MatchTicket | null): void {
  if (!open) return;
  if (next?.status === "matched" && next.sessionId) { connectOnline(next.sessionId); return; }
  search = next;
  if (next?.status !== "queued") { stopPoll(); return; }
  const version = generation;
  poll = setTimeout(() => {
    poll = null;
    void matchmaking.ticket().then(result => {
      if (version === generation) checkTicket(result);
    }, error => {
      if (version === generation) { search = null; lobbyNote = errorText(error); }
    });
  }, 1400);
}

function button(id: string, title: string, width: number, disabled = false): boolean {
  return ui.id(id).style(__l10nStyle("btn"), __l10nStyle({ width })).button(title, { disabled });
}

function lobbyRoom(current: Room, width: number): void {
  const humans = current.participants.filter(seat => !seat.isAi);
  ui.paragraph(tr("Friend table · {n} players", { n: humans.length }), width);
  for (const seat of humans) ui.paragraph(seat.displayName || seat.username, width);
  if (current.gameSessionId) {
    if (button("online-resume-room", tr("Rejoin online hand"), width, busy)) connectOnline(current.gameSessionId);
  } else {
    if (current.joinCode && button("online-copy-code", tr("Copy room code {code}", { code: current.joinCode }), width)) {
      try { clipboard.writeText(current.joinCode); lobbyNote = tr("Room code copied."); }
      catch { lobbyNote = current.joinCode; }
    }
    if (current.hostUserId === player()?.userId) {
      if (button("online-start-friends", tr("Start friend hand"), width, busy)) {
        run(async live => { const started = await rooms.start(current.id); if (live()) adoptRoom(started, true); });
      }
    } else ui.paragraph(tr("Waiting for the host to deal."), width);
  }
  if (button("online-leave-room", tr("Leave friend table"), width, busy)) {
    run(async live => {
      await rooms.leave(current.id);
      if (!live()) return;
      if (current.gameSessionId === storedId) {
        storedId = "";
        try { storage.remove(resumeKey()); } catch { /* an ended session cannot be reopened */ }
      }
      closeRoomSocket();
      room = null;
    });
  }
}

function lobbyChoices(width: number): void {
  if (storedId && button("online-resume", tr("Rejoin online hand"), width, busy)) connectOnline(storedId);
  if (button("online-open-search", tr("Find an open table"), width, busy)) {
    run(async live => { const ticket = await matchmaking.enqueue([]); if (live()) checkTicket(ticket); });
  }
  ui.paragraph(tr("Open seats are filled by bots."), width);
  ui.style(__l10nStyle("h2")).label(tr("Friend table rules"));
  house.stacking = ui.id("online-stacking").checkbox(tr("Stacking"), house.stacking);
  house.drawToMatch = ui.id("online-draw-match").checkbox(tr("Draw to match"), house.drawToMatch);
  house.swapHands = ui.id("online-swap").checkbox(tr("Zero-seven swap"), house.swapHands);
  house.callLast = ui.id("online-last-card").checkbox(tr("Last-card call"), house.callLast);
  house.teams = ui.id("online-teams").checkbox(tr("Two against two"), house.teams);
  if (button("online-host-friends", tr("Host a friend table"), width, busy)) {
    run(async live => {
      const created = await rooms.create({ teamCount: 1, seatsPerTeam: 4, isVisible: false, joinInProgress: false,
        backfillAiPlayers: false, metadata: { colorEights: true, ...house } });
      const ready = created.status === "lobby" ? await rooms.open(created.id) : created;
      if (live()) adoptRoom(ready, true);
    });
  }
  joinCode = ui.textField("online-friend-code", joinCode, { placeholder: tr("Room code"), maxChars: 24, width: Math.min(width, 250) });
  if ((button("online-join-friends", tr("Join a friend table"), width, busy || !joinCode.trim()) || ui.submitted("online-friend-code")) && joinCode.trim()) {
    run(async live => { const joined = await rooms.joinByCode(joinCode.trim()); if (live()) adoptRoom(joined, true); });
  }
}

export function drawOnlineLobby(width: number, onBack: () => void): void {
  ui.column("color-online", () => {
    ui.style(__l10nStyle("h2")).label(tr("Online tables"));
    if (!player()) {
      ui.paragraph(tr("Sign in to join an online card table."), width);
      if (button("online-sign-in", tr("starhermit.signIn"), width, busy)) {
        run(async live => { if (await requestSignIn() && live()) openOnlineLobby(); });
      }
    } else if (room) lobbyRoom(room, width);
    else if (search?.status === "queued") {
      ui.paragraph(tr("Looking for another player…"), width);
      if (button("online-cancel-search", tr("Cancel search"), width, busy)) {
        run(async live => { await matchmaking.cancel(); if (live()) { stopPoll(); search = null; } });
      }
    } else lobbyChoices(width);
    if (lobbyNote) ui.paragraph(lobbyNote, width);
    if (button("online-lobby-back", tr("Back"), width)) { closeOnlineLobby(); onBack(); }
  }, { width, spacing: 7, align: "start" });
}
