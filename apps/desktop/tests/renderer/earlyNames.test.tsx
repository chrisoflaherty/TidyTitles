// @vitest-environment jsdom
/** Names shown while a fetch still runs: UI state and table rows. */

import { act, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "../../src/renderer/src/App";
import { availability, initialUiState, listCounts, reducer, type UiState } from "../../src/renderer/src/state";
import { EVENTS, type AppState, type EarlyName } from "../../src/shared/ipc";
import { appState, createFakeApi, file, matrix, op } from "./fixtures";

const files = [file(1, "matrix.mkv"), file(2, "other.mkv"), file(3, "same (2001).mkv")];
const fetching = (fetchId = 1, over: Partial<AppState> = {}) => appState({ files, busy: "fetching", fetchId, ...over });
const name = (id: number, destination: string): EarlyName => ({ id, destination, kind: "movie" });
const names = [name(1, "/media/The Matrix (1999).mkv")];

const withState = (state: AppState, ui: UiState = initialUiState) => reducer(ui, { type: "state", state });
const withNames = (ui: UiState, fetchId = 1, list = names) => reducer(ui, { type: "earlyNames", event: { fetchId, names: list } });

describe("early names in the UI state", () => {
  it("collects names during a fetch, without touching the plan", () => {
    let ui = withNames(withState(fetching()));
    ui = withNames(ui, 1, [name(2, "/media/Other.mkv")]);
    expect([...ui.earlyNames!.keys()]).toEqual([1, 2]);
    expect(ui.app!.operations).toBeNull();
    expect(availability(ui.app).rename).toBe(false);
    expect(listCounts(ui.app!)).toMatchObject({ ready: 0, skipped: 0 });
    // Another snapshot of the same fetch keeps them.
    expect(withState(fetching(), ui).earlyNames).toBe(ui.earlyNames);
  });

  it.each([
    ["the plan arrives", appState({ files, fetchId: 1, plan: "planned", operations: files.map((f) => op(f)) })],
    ["the fetch is canceled or fails", appState({ files, fetchId: 1 })],
    ["files are added or removed", appState({ files: files.slice(1), fetchId: 1 })],
    ["another task starts", appState({ files, fetchId: 1, busy: "adding" })],
    ["a new fetch starts", fetching(2)],
  ])("clears them when %s", (_when, state) => {
    expect(withState(state, withNames(withState(fetching()))).earlyNames).toBeNull();
  });

  it("ignores late names of an ended or older fetch", () => {
    const ended = withState(appState({ files, fetchId: 1 }));
    expect(withNames(ended)).toBe(ended);
    const newer = withState(fetching(2));
    expect(withNames(newer, 1)).toBe(newer);
    expect(withNames(initialUiState)).toBe(initialUiState);
  });
});

describe("early names in the list", () => {
  async function renderFetching(state = fetching()) {
    const { emit } = createFakeApi(state);
    render(<App />);
    await screen.findByTestId("file-table");
    const send = (list: EarlyName[], fetchId = 1) => act(() => emit(EVENTS.earlyNames, { fetchId, names: list }));
    return { emit, send, rows: () => screen.getAllByTestId("file-row") };
  }

  it("shows a found name as provisional; other rows and the row count stay as they are", async () => {
    const { send, rows } = await renderFetching();
    send([...names, name(3, "/media/same (2001).mkv"), name(99, "/media/not in the list.mkv")]);
    const [first, second, third] = rows();
    expect(within(first!).getByTestId("early-name").textContent).toContain("The Matrix (1999).mkv");
    expect(within(first!).getByTestId("status-badge").textContent).toBe("Found");
    expect(first!.hasAttribute("data-tone")).toBe(false);
    expect(within(second!).getByTestId("status-badge").textContent).toBe("Not fetched");
    expect(third!.textContent).toContain("Unchanged");
    expect(rows()).toHaveLength(3);
    expect(screen.queryByTestId("row-actions")).toBeNull();
    expect((screen.getByTestId("rename") as HTMLButtonElement).disabled).toBe(true);
    // Changing rows are not announced one by one.
    expect(screen.getByTestId("file-table").closest("[aria-live]")).toBeNull();
    expect(screen.getByRole("main").getAttribute("aria-busy")).toBe("true");
  });

  it("labels a name that goes to an output folder", async () => {
    const { send, rows } = await renderFetching(fetching(1, { output: { movie: "/films", tv: "", music: "" } }));
    send([name(1, "/films/The Matrix (1999).mkv")]);
    expect(within(rows()[0]!).getByTestId("dest-elsewhere").textContent).toContain("films/The Matrix (1999).mkv");
  });

  it("gives way to the plan, or to nothing after a cancel", async () => {
    const { emit, send, rows } = await renderFetching();
    send(names);
    const operations = [op(files[0]!, { newName: "The Matrix (1999) (1).mkv", metadata: { ...matrix, verificationStatus: "auto_matched" } }), op(files[1]!), op(files[2]!)];
    act(() => emit(EVENTS.state, appState({ files, fetchId: 1, plan: "planned", operations })));
    expect(rows()[0]!.textContent).toContain("The Matrix (1999) (1).mkv");
    expect(within(rows()[0]!).getByTestId("status-badge").textContent).toBe("Auto-matched");
    expect(screen.queryByTestId("early-name")).toBeNull();

    act(() => emit(EVENTS.state, fetching(2)));
    send(names, 1);
    expect(screen.queryByTestId("early-name")).toBeNull();
    send(names, 2);
    expect(screen.getAllByTestId("early-name")).toHaveLength(1);
    act(() => emit(EVENTS.state, appState({ files, fetchId: 2 })));
    expect(screen.queryByTestId("early-name")).toBeNull();
    expect(within(rows()[0]!).getByTestId("status-badge").textContent).toBe("Not fetched");
  });

  it("keeps an open question usable while rows fill in", async () => {
    const { emit, send } = await renderFetching();
    act(() => emit(EVENTS.selectionRequest, { id: "q", filename: "other.mkv", kind: "movie", options: [matrix, { ...matrix, id: 2, title: "Two" }] }));
    const second = screen.getAllByRole("radio", { hidden: true })[1] as HTMLInputElement;
    act(() => second.click());
    act(() => second.focus());
    send(names);
    expect(screen.getByTestId("selection-dialog")).toBeTruthy();
    expect(second.checked).toBe(true);
    expect(document.activeElement).toBe(second);
  });
});
