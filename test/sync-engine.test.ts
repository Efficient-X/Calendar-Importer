import { beforeEach, describe, expect, it, vi } from "vitest";
import { TFile, type App } from "obsidian";
import { DEFAULT_SETTINGS } from "../src/defaults";
import { CalendarTaskSyncEngine, pruneSyncCache } from "../src/syncEngine";
import type { CalendarTaskSyncSettings } from "../src/types";

const mocks = vi.hoisted(() => ({
  requestUrl: vi.fn(),
}));

vi.mock("obsidian", () => ({
  normalizePath: (value: string) => value.replace(/\\/g, "/"),
  requestUrl: mocks.requestUrl,
  TFile: class TFile {},
  TFolder: class TFolder {},
}));

describe("sync write safety", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(new Date("2026-07-15T00:00:00Z").getTime());
    vi.stubGlobal("window", { setTimeout });
    vi.stubGlobal("navigator", { onLine: true });
    mocks.requestUrl.mockReset();
  });

  it.each([false, true])("respects disabled note creation with daily notes = %s", async (useDailyNotes) => {
    const create = vi.fn();
    const createFolder = vi.fn();
    const process = vi.fn();
    const app = { vault: { getAbstractFileByPath: () => null, create, createFolder, process } } as unknown as App;
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS, syncCache: {}, timezone: "UTC", createNoteIfMissing: false,
      useDailyNotes, errorReportingEnabled: false,
      feeds: [{ id: "work", name: "Work", url: "https://calendar.example/work.ics", enabled: true }],
    };
    mocks.requestUrl.mockResolvedValue({ status: 200, text: [
      "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:test",
      "SUMMARY:Test meeting", "DTSTART:20260716T090000Z", "END:VEVENT", "END:VCALENDAR",
    ].join("\r\n") });

    const result = await new CalendarTaskSyncEngine(app, () => settings).sync();

    expect(result.success).toBe(false);
    expect(result.errors.join(" ")).toContain("note creation is disabled");
    expect(create).not.toHaveBeenCalled();
    expect(createFolder).not.toHaveBeenCalled();
    expect(process).not.toHaveBeenCalled();
    expect(settings.syncCache).toEqual({});
  });

  it.each(["clear", "reopen"])("stops delayed %s actions when the device becomes read-only", async (action) => {
    const file = Object.assign(new TFile(), { path: DEFAULT_SETTINGS.calendarNotePath });
    const original = "## My Calendar Events\n- [x] Keep completed\n";
    let content = original;
    let writable = true;
    const app = {
      vault: {
        getAbstractFileByPath: () => file,
        process: vi.fn(async (_file: TFile, update: (value: string) => string) => {
          writable = false;
          content = update(content);
          return content;
        }),
      },
    } as unknown as App;
    const settings = { ...DEFAULT_SETTINGS, syncCache: {} };
    const engine = new CalendarTaskSyncEngine(app, () => settings, () => writable);

    await expect(action === "clear" ? engine.clearCompletedCalendarTasks() : engine.reopenCompletedCalendarTasks("all"))
      .rejects.toThrow("read-only");
    expect(content).toBe(original);
    expect(settings.syncCache).toEqual({});
  });

  it("retries an interrupted note write without duplicating tasks or committing a failed cache", async () => {
    const file = Object.assign(new TFile(), { path: DEFAULT_SETTINGS.calendarNotePath });
    let content = "Personal notes\n\n## My Calendar Events\n";
    let failWrite = true;
    const app = {
      vault: {
        getAbstractFileByPath: () => file,
        process: vi.fn(async (_file: TFile, update: (value: string) => string) => {
          const next = update(content);
          if (failWrite) throw new Error("Synthetic interrupted write");
          content = next;
          return content;
        }),
      },
    } as unknown as App;
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS, syncCache: {}, timezone: "UTC", includeColorSwatch: false,
      feeds: [{ id: "work", name: "Work", url: "https://calendar.example/work.ics", enabled: true }],
    };
    mocks.requestUrl.mockResolvedValue({ status: 200, text: [
      "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:test",
      "SUMMARY:Test meeting", "DTSTART:20260716T090000Z", "END:VEVENT", "END:VCALENDAR",
    ].join("\r\n") });
    const engine = new CalendarTaskSyncEngine(app, () => settings);
    expect((await engine.sync()).success).toBe(false);
    expect(settings.syncCache).toEqual({});
    expect(content).not.toContain("Test meeting");
    failWrite = false;
    expect((await engine.sync()).success).toBe(true);
    const successfulContent = content;
    expect((await engine.sync()).success).toBe(true);
    expect(content).toBe(successfulContent);
    expect(content.match(/Test meeting/g)).toHaveLength(1);
    expect(content).toContain("Personal notes");
    expect(Object.keys(settings.syncCache)).toHaveLength(1);
  });

  it("backs up and repairs contaminated heading duplicates across repeated imports", async () => {
    const dateMarker = String.fromCodePoint(0x1f4c5);
    const swatch = '<span class="calendar-importer-swatch" style="color:#0088FF">■</span>';
    const other = `- [ ] ${swatch} [[Calendar/Synthetic/260714 - Other event|Other event]] - Tuesday - All day ${dateMarker} 2026-07-14`;
    const first = `- [ ] First meeting - Thursday - 09:00 ${dateMarker} 2026-07-16`;
    const second = `- [x] Second meeting - Thursday - 10:00 ${dateMarker} 2026-07-16`;
    let content = ["Personal introduction", "## My Calendar Events", first, second,
      `### My Calendar Events ${other}`, first, second, "## Personal tasks", "- [ ] Keep me"].join("\n");
    const original = content;
    const file = Object.assign(new TFile(), { path: DEFAULT_SETTINGS.calendarNotePath });
    const backups: string[] = [];
    let backupUnavailable = true;
    const process = vi.fn(async (_file: TFile, update: (value: string) => string) => { content = update(content); return content; });
    const app = { vault: {
      getAbstractFileByPath: (path: string) => path === file.path ? file : null,
      read: vi.fn(async () => content),
      create: vi.fn(async (_path: string, value: string) => {
        if (backupUnavailable) throw new Error("Synthetic backup failure");
        backups.push(value);
        return new TFile();
      }),
      process,
    } } as unknown as App;
    const settings: CalendarTaskSyncSettings = { ...DEFAULT_SETTINGS, syncCache: {}, timezone: "UTC", includeColorSwatch: false,
      feeds: [{ id: "synthetic", name: "Synthetic", url: "https://calendar.example/test.ics", enabled: true }] };
    mocks.requestUrl.mockResolvedValue({ status: 200, text: ["BEGIN:VCALENDAR", "VERSION:2.0",
      "BEGIN:VEVENT", "UID:first", "SUMMARY:First meeting", "DTSTART:20260716T090000Z", "END:VEVENT",
      "BEGIN:VEVENT", "UID:second", "SUMMARY:Second meeting", "DTSTART:20260716T100000Z", "END:VEVENT",
      "END:VCALENDAR"].join("\r\n") });
    const engine = new CalendarTaskSyncEngine(app, () => settings);
    expect((await engine.sync()).success).toBe(false);
    expect(content).toBe(original);
    expect(settings.syncCache).toEqual({});
    expect(process).not.toHaveBeenCalled();
    backupUnavailable = false;
    expect((await engine.sync()).success).toBe(true);
    expect(backups).toEqual([original]);
    expect(content.match(/First meeting/g)).toHaveLength(1);
    expect(content.match(/Second meeting/g)).toHaveLength(1);
    expect(content.match(/^## My Calendar Events$/gm)).toHaveLength(1);
    expect(content).not.toContain("<span");
    expect(content).not.toContain("Other event");
    expect(content).toContain(second);
    expect(content).toContain("## Personal tasks\n- [ ] Keep me");
    const repaired = content;
    expect((await engine.sync()).success).toBe(true);
    expect(content).toBe(repaired);
    expect(backups).toEqual([original]);
  });

  it("keeps last-good tasks and cache through malformed and partial feeds, but accepts a valid empty feed", async () => {
    const file = Object.assign(new TFile(), { path: DEFAULT_SETTINGS.calendarNotePath });
    let content = "Personal notes\n\n## My Calendar Events\n";
    const process = vi.fn(async (_file: TFile, update: (value: string) => string) => {
      content = update(content);
      return content;
    });
    const app = { vault: { getAbstractFileByPath: () => file, process } } as unknown as App;
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS, timezone: "UTC", syncCache: {}, includeColorSwatch: false,
      errorReportingEnabled: false,
      feeds: [{ id: "work", name: "Work", url: "https://calendar.example/work.ics", enabled: true }],
    };
    const event = ["BEGIN:VEVENT", "UID:meeting", "SUMMARY:Keep this meeting", "DTSTART:20260716T090000Z", "END:VEVENT"];
    const malformed = ["BEGIN:VEVENT", "UID:broken", "DTSTART:unparseable", "END:VEVENT"];
    const noStart = ["BEGIN:VEVENT", "UID:missing-start", "SUMMARY:Missing DTSTART", "END:VEVENT"];
    const ics = (lines: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...lines, "END:VCALENDAR"].join("\r\n");
    const engine = new CalendarTaskSyncEngine(app, () => settings);
    mocks.requestUrl.mockResolvedValue({ status: 200, text: ics(event) });
    expect((await engine.sync()).success).toBe(true);
    expect(content).toContain("Keep this meeting");
    const lastGoodContent = content;
    const lastGoodCache = structuredClone(settings.syncCache);
    expect(Object.keys(lastGoodCache)).toHaveLength(1);

    for (const response of [
      { status: 200, text: ics(malformed) },
      { status: 200, text: ics(noStart) },
      { status: 200, text: ics(event).replace("END:VEVENT", "END:VTODO") },
      { status: 200, text: ics([...event.map((line) => line.replace("Keep this meeting", "Partial update")), ...malformed]) },
      { status: 206, text: ics([]) },
    ]) {
      process.mockClear();
      mocks.requestUrl.mockResolvedValue(response);
      expect((await engine.sync()).success).toBe(false);
      expect(process).not.toHaveBeenCalled();
      expect(content).toBe(lastGoodContent);
      expect(settings.syncCache).toEqual(lastGoodCache);
    }

    mocks.requestUrl.mockResolvedValue({ status: 200, text: ics([]) });
    expect((await engine.sync()).success).toBe(true);
    expect(content).not.toContain("Keep this meeting");
    expect(content).toContain("Personal notes");
    expect(settings.syncCache).toEqual({});
  });

  it.each([
    { timezone: "America/New_York", now: "2026-11-01T12:00:00Z", day: "20261101", previous: "20261031",
      next: "20261102", earlier: "20261101T033000Z", later: "20261101T050000Z" },
    { timezone: "Pacific/Auckland", now: "2026-09-27T02:00:00Z", day: "20260927", previous: "20260926",
      next: "20260928", earlier: "20260926T113000Z", later: "20260926T140000Z" },
  ])("limits daily-note writes to configured dates in $timezone across DST", async ({ timezone, now, day, previous, next, earlier, later }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(now));
    try {
      const filePath = (date: string) => date.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3.md");
      const priorFile = Object.assign(new TFile(), { path: filePath(previous) });
      const todayFile = Object.assign(new TFile(), { path: filePath(day) });
      const priorContent = "Yesterday's personal and imported tasks must be left alone.\n";
      const notes = new Map([[priorFile.path, priorContent], [todayFile.path, "Today's personal tasks.\n"]]);
      const process = vi.fn(async (file: TFile, update: (value: string) => string) => {
        const content = update(notes.get(file.path) ?? "");
        notes.set(file.path, content);
        return content;
      });
      const app = { vault: {
        getAbstractFileByPath: (path: string) => [priorFile, todayFile].find((file) => file.path === path),
        process,
      } } as unknown as App;
      const settings: CalendarTaskSyncSettings = {
        ...DEFAULT_SETTINGS, timezone, useDailyNotes: true, includeAllDayEvents: true, pastDays: 0, futureDays: 0,
        dailyNoteTemplate: "YYYY-MM-DD.md", errorReportingEnabled: false, syncCache: {}, includeColorSwatch: false,
        feeds: [{ id: "work", name: "Work", url: "https://calendar.example/work.ics", enabled: true }],
      };
      mocks.requestUrl.mockResolvedValue({ status: 200, text: [
        "BEGIN:VCALENDAR", "VERSION:2.0",
        "BEGIN:VEVENT", "UID:yesterday-only", "SUMMARY:Yesterday only", `DTSTART;VALUE=DATE:${previous}`, `DTEND;VALUE=DATE:${day}`, "END:VEVENT",
        "BEGIN:VEVENT", "UID:overnight", "SUMMARY:Overnight event", `DTSTART:${earlier}`, `DTEND:${later}`, "END:VEVENT",
        "BEGIN:VEVENT", "UID:daily", "SUMMARY:Daily all-day event", `DTSTART;VALUE=DATE:${previous}`, "RRULE:FREQ=DAILY;COUNT=3", "END:VEVENT",
        "BEGIN:VEVENT", "UID:holiday", "SUMMARY:Multi-day holiday", `DTSTART;VALUE=DATE:${previous}`, `DTEND;VALUE=DATE:${next}`, "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n") });
      const result = await new CalendarTaskSyncEngine(app, () => settings).sync();
      expect(result.success).toBe(true);
      expect(process.mock.calls.map(([file]) => file.path)).toEqual([todayFile.path]);
      expect(notes.get(priorFile.path)).toBe(priorContent);
      expect(notes.get(todayFile.path)).toContain("Today's personal tasks");
      expect(notes.get(todayFile.path)).toContain("Daily all-day event");
      expect(notes.get(todayFile.path)).toContain("Multi-day holiday");
      expect(notes.get(todayFile.path)).not.toContain("Yesterday only");
      expect(notes.get(todayFile.path)).not.toContain("Overnight event");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not touch notes when a feed request fails", async () => {
    const process = vi.fn();
    const app = {
      vault: {
        process,
      },
    } as unknown as App;
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS,
      feeds: [{
        id: "private-feed",
        name: "Private calendar",
        url: "https://calendar.example/private/secret-token/basic.ics",
        enabled: true,
      }],
    };
    mocks.requestUrl.mockRejectedValue(new Error(`Failed ${settings.feeds[0].url}`));

    const result = await new CalendarTaskSyncEngine(app, () => settings).sync();

    expect(result.success).toBe(false);
    expect(result.message).toContain("No notes were changed");
    expect(result.errors.join("\n")).not.toContain("secret-token");
    expect(process).not.toHaveBeenCalled();
  });

  it("does not clear notes when no enabled feed has a URL", async () => {
    const process = vi.fn();
    const app = { vault: { process } } as unknown as App;
    const settings: CalendarTaskSyncSettings = { ...DEFAULT_SETTINGS, feeds: [] };

    const result = await new CalendarTaskSyncEngine(app, () => settings).sync();

    expect(result.success).toBe(false);
    expect(result.errors[0]).toContain("No enabled calendar feeds");
    expect(process).not.toHaveBeenCalled();
  });

  it("keeps a secondary device read-only, including completion actions", async () => {
    const process = vi.fn();
    const app = { vault: { process } } as unknown as App;
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS,
      feeds: [{ id: "work", name: "Work", url: "https://calendar.example/work.ics", enabled: true }],
    };
    const engine = new CalendarTaskSyncEngine(app, () => settings, () => false);

    const result = await engine.sync();
    expect(result.skipped).toBe(true);
    expect(result.message).toContain("read-only on this device");
    expect(mocks.requestUrl).not.toHaveBeenCalled();
    expect(process).not.toHaveBeenCalled();
    await expect(engine.clearCompletedCalendarTasks()).rejects.toThrow("read-only");
    await expect(engine.reopenCompletedCalendarTasks("all")).rejects.toThrow("read-only");
  });

  it("repairs a merged desktop/iPad note without reviving completed events", async () => {
    const checked = "- [x] Safe update - Thursday - 09:00-10:00 📅 2026-07-16 ✅ 2026-07-16";
    const unchecked = "- [ ] Safe update - Thursday - 09:00-10:00 📅 2026-07-16";
    let content = [
      "## My Calendar Events", unchecked, "",
      "## Completed Calendar Tasks", checked, "",
      "## My Calendar Events", unchecked, "",
      "## Completed Calendar Tasks", checked,
    ].join("\n");
    const file = new TFile();
    Object.assign(file, { path: "Calendar/My Calendar Events.md" });
    const create = vi.fn(async () => new TFile());
    const app = {
      workspace: { getLeavesOfType: vi.fn(() => []) },
      vault: {
        getAbstractFileByPath: vi.fn((path: string) => path === file.path ? file : null),
        read: vi.fn(async () => content),
        create,
        process: vi.fn(async (_file: TFile, update: (value: string) => string) => {
          content = update(content);
          return content;
        }),
      },
    } as unknown as App;
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS,
      syncCache: {},
      timezone: "UTC",
      feeds: [{ id: "work", name: "Work", url: "https://calendar.example/work.ics", enabled: true }],
    };
    mocks.requestUrl.mockResolvedValue({
      status: 200,
      text: ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:sync-test", "SUMMARY:Safe update", "DTSTART:20260716T090000Z", "DTEND:20260716T100000Z", "END:VEVENT", "END:VCALENDAR"].join("\r\n"),
    });

    const result = await new CalendarTaskSyncEngine(app, () => settings).sync();

    expect(result.success).toBe(true);
    expect((content.match(/Safe update/g) ?? [])).toHaveLength(1);
    expect(content).toContain(checked);
    expect(content).not.toContain(unchecked);
    expect((content.match(/## My Calendar Events/g) ?? [])).toHaveLength(1);
    expect((content.match(/## Completed Calendar Tasks/g) ?? [])).toHaveLength(1);
    expect(create).toHaveBeenCalledOnce();
  });

  it("records a failed feed in Error Reporting without replacing calendar tasks", async () => {
    let content = "## My Calendar Events\n- [ ] Keep this task\n";
    const file = new TFile();
    Object.assign(file, { path: "Calendar/My Calendar Events.md" });
    const app = {
      workspace: { getLeavesOfType: vi.fn(() => []) },
      vault: {
        getAbstractFileByPath: vi.fn(() => file),
        process: vi.fn(async (_file: TFile, update: (value: string) => string) => {
          content = update(content);
          return content;
        }),
      },
    } as unknown as App;
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS,
      feeds: [{
        id: "private-feed",
        name: "Private calendar",
        url: "https://calendar.example/private/secret-token/basic.ics",
        enabled: true,
      }],
    };
    mocks.requestUrl.mockRejectedValue(new Error(`Failed ${settings.feeds[0].url}`));

    const result = await new CalendarTaskSyncEngine(app, () => settings).sync();

    expect(result.success).toBe(false);
    expect(result.notePath).toBe("Calendar/My Calendar Events.md");
    expect(content).toContain("- [ ] Keep this task");
    expect(content).toContain("## Error Reporting");
    expect(content).toContain("Calendar feed needs attention");
    expect(content).not.toContain("secret-token");
  });

  it("does not report an excluded event that is already completed", async () => {
    let content = [
      "## My Calendar Events",
      "",
      "## Completed Calendar Tasks",
      "- [x] Focus day - Wednesday - All day 📅 2026-07-15",
      "",
    ].join("\n");
    const file = new TFile();
    Object.assign(file, { path: "Calendar/My Calendar Events.md" });
    const app = {
      workspace: { getLeavesOfType: vi.fn(() => []) },
      vault: {
        getAbstractFileByPath: vi.fn(() => file),
        process: vi.fn(async (_file: TFile, update: (value: string) => string) => {
          content = update(content);
          return content;
        }),
      },
    } as unknown as App;
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS,
      timezone: "UTC",
      includeAllDayEvents: false,
      includeColorSwatch: false,
      feeds: [{ id: "private", name: "Private", url: "https://calendar.example/private.ics", enabled: true }],
    };
    mocks.requestUrl.mockResolvedValue({
      status: 200,
      text: [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:focus-day",
        "SUMMARY:Focus day",
        "DTSTART;VALUE=DATE:20260715",
        "DTEND;VALUE=DATE:20260716",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    });

    const result = await new CalendarTaskSyncEngine(app, () => settings).sync();

    expect(result.success).toBe(true);
    expect(content).toContain("## Completed Calendar Tasks");
    expect(content).not.toContain("**Focus day**");
  });

  it("skips sync before fetching or writing when the device is offline", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    const process = vi.fn();
    const getLeavesOfType = vi.fn(() => []);
    const app = {
      workspace: { getLeavesOfType },
      vault: { process },
    } as unknown as App;
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS,
      feeds: [{
        id: "work",
        name: "Work",
        url: "https://calendar.example/work.ics",
        enabled: true,
      }],
    };

    const result = await new CalendarTaskSyncEngine(app, () => settings).sync();

    expect(result.success).toBe(false);
    expect(result.skipped).toBe(true);
    expect(result.errors[0]).toContain("No internet connection detected");
    expect(mocks.requestUrl).not.toHaveBeenCalled();
    expect(getLeavesOfType).not.toHaveBeenCalled();
    expect(process).not.toHaveBeenCalled();
  });

  it("updates notes through Vault.process and records their cache path", async () => {
    let content = "# Calendar\n";
    const file = new TFile();
    Object.assign(file, { path: "Calendar/My Calendar Events.md" });
    const process = vi.fn(async (_file: TFile, update: (value: string) => string) => {
      content = update(content);
      return content;
    });
    const app = {
      vault: {
        getAbstractFileByPath: vi.fn(() => file),
        process,
      },
    } as unknown as App;
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS,
      timezone: "UTC",
      feeds: [{
        id: "work",
        name: "Work",
        url: "https://calendar.example/work.ics",
        enabled: true,
      }],
    };
    mocks.requestUrl.mockResolvedValue({
      status: 200,
      text: [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:sync-test",
        "SUMMARY:Safe update",
        "DTSTART:20260716T090000Z",
        "DTEND:20260716T100000Z",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    });

    const result = await new CalendarTaskSyncEngine(app, () => settings).sync();

    expect(result.success).toBe(true);
    expect(process).toHaveBeenCalledOnce();
    expect(content).toContain("Safe update");
    expect(Object.values(settings.syncCache)[0].notePath).toBe("Calendar/My Calendar Events.md");
  });

  it("moves checked tasks first, filters them from the cache, and rebuilds only active tasks", async () => {
    const eventId = "work:sync-test:2026-07-16T09:00:00Z";
    let content = [
      "## My Calendar Events",
      `- [x] Safe update - Thursday - 09:00-10:00 📅 2026-07-16 <!-- calendar-importer:event ${encodeURIComponent(eventId)} -->`,
      "",
      "## Completed Calendar Tasks",
      "",
    ].join("\n");
    const file = new TFile();
    Object.assign(file, { path: "Calendar/My Calendar Events.md" });
    const app = {
      vault: {
        getAbstractFileByPath: vi.fn(() => file),
        process: vi.fn(async (_file: TFile, update: (value: string) => string) => {
          content = update(content);
          return content;
        }),
      },
    } as unknown as App;
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS,
      timezone: "UTC",
      feeds: [{ id: "work", name: "Work", url: "https://calendar.example/work.ics", enabled: true }],
    };
    mocks.requestUrl.mockResolvedValue({
      status: 200,
      text: [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:sync-test",
        "SUMMARY:Safe update",
        "DTSTART:20260716T090000Z",
        "DTEND:20260716T100000Z",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:still-active",
        "SUMMARY:Still active",
        "DTSTART:20260717T090000Z",
        "DTEND:20260717T100000Z",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    });

    const result = await new CalendarTaskSyncEngine(app, () => settings).sync();

    expect(result.success).toBe(true);
    expect(result.changeSummary?.completedMoved).toBe(1);
    expect(content).toContain("## Completed Calendar Tasks\n- [x] Safe update - Thursday - 09:00-10:00 📅 2026-07-16");
    expect(content).not.toContain("- [ ] Safe update - Thursday - 09:00-10:00 📅 2026-07-16");
    expect(content).toContain("## My Calendar Events\n- [ ] Still active");
    expect(content).not.toContain("calendar-importer:event");
    expect(Object.values(settings.syncCache)).toHaveLength(1);
    expect(Object.values(settings.syncCache)[0].rendered).toContain("Still active");
    expect(Object.values(settings.syncCache)[0].rendered).not.toContain("calendar-importer:event");
  });

  it("saves an open calendar note before moving checked tasks", async () => {
    let content = [
      "## My Calendar Events",
      "- [ ] Safe update - Thursday - 09:00-10:00 ðŸ“… 2026-07-16",
      "",
      "## Completed Calendar Tasks",
      "",
    ].join("\n");
    const editorContent = content.replace("- [ ] Safe update", "- [x] Safe update");
    const file = new TFile();
    Object.assign(file, { path: "Calendar/My Calendar Events.md" });
    const save = vi.fn(async () => {
      content = editorContent;
    });
    const process = vi.fn(async (_file: TFile, update: (value: string) => string) => {
      content = update(content);
      return content;
    });
    const app = {
      workspace: {
        getLeavesOfType: vi.fn(() => [{
          view: {
            file,
            save,
          },
        }]),
      },
      vault: {
        getAbstractFileByPath: vi.fn(() => file),
        process,
      },
    } as unknown as App;
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS,
      syncCache: {},
      timezone: "UTC",
      feeds: [{ id: "work", name: "Work", url: "https://calendar.example/work.ics", enabled: true }],
    };
    mocks.requestUrl.mockResolvedValue({
      status: 200,
      text: [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:sync-test",
        "SUMMARY:Safe update",
        "DTSTART:20260716T090000Z",
        "DTEND:20260716T100000Z",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    });

    const result = await new CalendarTaskSyncEngine(app, () => settings).sync();

    expect(result.success).toBe(true);
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(process.mock.invocationCallOrder[0]);
    expect(result.changeSummary?.completedMoved).toBe(1);
    expect(content).toContain("## My Calendar Events\n\n## Completed Calendar Tasks");
    expect(content).toContain("## Completed Calendar Tasks\n- [x] Safe update - Thursday - 09:00-10:00 📅 2026-07-16");
    expect(content).not.toContain("- [ ] Safe update - Thursday - 09:00-10:00 📅 2026-07-16");
    expect(Object.values(settings.syncCache)).toHaveLength(0);
  });

  it("lets other open markdown views settle before reading the calendar note", async () => {
    let content = [
      "## My Calendar Events",
      "- [ ] Safe update - Thursday - 09:00-10:00 ðŸ“… 2026-07-16",
      "",
      "## Completed Calendar Tasks",
      "",
    ].join("\n");
    const file = new TFile();
    Object.assign(file, { path: "Calendar/My Calendar Events.md" });
    const dailyFile = new TFile();
    Object.assign(dailyFile, { path: "Daily/2026-07-16.md" });
    const dailySave = vi.fn(async () => {
      content = content.replace("- [ ] Safe update", "- [x] Safe update");
    });
    const process = vi.fn(async (_file: TFile, update: (value: string) => string) => {
      content = update(content);
      return content;
    });
    const app = {
      workspace: {
        getLeavesOfType: vi.fn(() => [{
          view: {
            file: dailyFile,
            save: dailySave,
          },
        }]),
      },
      vault: {
        getAbstractFileByPath: vi.fn(() => file),
        process,
      },
    } as unknown as App;
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS,
      syncCache: {},
      timezone: "UTC",
      feeds: [{ id: "work", name: "Work", url: "https://calendar.example/work.ics", enabled: true }],
    };
    mocks.requestUrl.mockResolvedValue({
      status: 200,
      text: [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:sync-test",
        "SUMMARY:Safe update",
        "DTSTART:20260716T090000Z",
        "DTEND:20260716T100000Z",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    });

    const result = await new CalendarTaskSyncEngine(app, () => settings).sync();

    expect(result.success).toBe(true);
    expect(dailySave.mock.invocationCallOrder[0]).toBeLessThan(mocks.requestUrl.mock.invocationCallOrder[0]);
    expect(result.changeSummary?.completedMoved).toBe(1);
    expect(content).toContain("## Completed Calendar Tasks\n- [x] Safe update - Thursday - 09:00-10:00 📅 2026-07-16");
    expect(content).not.toContain("- [ ] Safe update - Thursday - 09:00-10:00 📅 2026-07-16");
    expect(Object.values(settings.syncCache)).toHaveLength(0);
  });

  it("does not rebuild completed events when Tasks moves tags before the due date", async () => {
    let content = [
      "## My Calendar Events",
      "",
      "## Completed Calendar Tasks",
      "- [x] Safe update - Thursday - 09:00-10:00 #Work 📅 2026-07-16 ✅ 2026-07-17",
      "",
    ].join("\n");
    const file = new TFile();
    Object.assign(file, { path: "Calendar/My Calendar Events.md" });
    const app = {
      workspace: {
        getLeavesOfType: vi.fn(() => []),
      },
      vault: {
        getAbstractFileByPath: vi.fn(() => file),
        process: vi.fn(async (_file: TFile, update: (value: string) => string) => {
          content = update(content);
          return content;
        }),
      },
    } as unknown as App;
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS,
      syncCache: {},
      timezone: "UTC",
      feeds: [{ id: "work", name: "Work", url: "https://calendar.example/work.ics", enabled: true, tags: "#Work" }],
    };
    mocks.requestUrl.mockResolvedValue({
      status: 200,
      text: [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:sync-test",
        "SUMMARY:Safe update",
        "DTSTART:20260716T090000Z",
        "DTEND:20260716T100000Z",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    });

    const result = await new CalendarTaskSyncEngine(app, () => settings).sync();

    expect(result.success).toBe(true);
    expect(content).toContain("## Completed Calendar Tasks\n- [x] Safe update - Thursday - 09:00-10:00 #Work 📅 2026-07-16 ✅ 2026-07-17");
    expect(content).not.toContain("- [ ] Safe update - Thursday - 09:00-10:00 📅 2026-07-16 #Work");
    expect(Object.values(settings.syncCache)).toHaveLength(0);
  });

  it("keeps completed tasks checked in chronological layout", async () => {
    let content = [
      "## My Calendar Events",
      "- [x] Safe update - Thursday - 09:00-10:00 #Work ðŸ“… 2026-07-16 âœ… 2026-07-17",
      "- [ ] Still active - Friday - 09:00-10:00 ðŸ“… 2026-07-17 #Work",
      "",
      "## Completed Calendar Tasks",
      "- [x] Old classic item - Wednesday - All day #Work ðŸ“… 2026-07-15 âœ… 2026-07-15",
      "",
    ].join("\n");
    const file = new TFile();
    Object.assign(file, { path: "Calendar/My Calendar Events.md" });
    const app = {
      workspace: { getLeavesOfType: vi.fn(() => []) },
      vault: {
        getAbstractFileByPath: vi.fn(() => file),
        process: vi.fn(async (_file: TFile, update: (value: string) => string) => {
          content = update(content);
          return content;
        }),
      },
    } as unknown as App;
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS,
      taskLayout: "chronological",
      syncCache: {},
      timezone: "UTC",
      feeds: [{ id: "work", name: "Work", url: "https://calendar.example/work.ics", enabled: true, tags: "#Work" }],
    };
    mocks.requestUrl.mockResolvedValue({
      status: 200,
      text: [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:sync-test",
        "SUMMARY:Safe update",
        "DTSTART:20260716T090000Z",
        "DTEND:20260716T100000Z",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:still-active",
        "SUMMARY:Still active",
        "DTSTART:20260717T090000Z",
        "DTEND:20260717T100000Z",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    });

    const result = await new CalendarTaskSyncEngine(app, () => settings).sync();

    expect(result.success).toBe(true);
    expect(content).toContain("## My Calendar Events\n- [x] Safe update - Thursday - 09:00-10:00");
    expect(content).toContain("- [ ] Still active - Friday - 09:00-10:00");
    expect(content).not.toContain("## Completed Calendar Tasks");
    expect(content).not.toContain("Old classic item");
    expect(Object.values(settings.syncCache)).toHaveLength(2);
    expect(settings.syncCache["work:sync-test:2026-07-16T09:00:00Z"]?.completed).toBe(true);
  });

  it("allows tasks to be unchecked again in chronological layout", async () => {
    let content = [
      "## My Calendar Events",
      "- [ ] Safe update - Thursday - 09:00-10:00 ðŸ“… 2026-07-16 #Work",
      "",
    ].join("\n");
    const file = new TFile();
    Object.assign(file, { path: "Calendar/My Calendar Events.md" });
    const app = {
      workspace: { getLeavesOfType: vi.fn(() => []) },
      vault: {
        getAbstractFileByPath: vi.fn(() => file),
        process: vi.fn(async (_file: TFile, update: (value: string) => string) => {
          content = update(content);
          return content;
        }),
      },
    } as unknown as App;
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS,
      taskLayout: "chronological",
      syncCache: {
        "work:sync-test:2026-07-16T09:00:00Z": {
          key: "work:sync-test:2026-07-16T09:00:00Z",
          rendered: "- [x] Safe update - Thursday - 09:00-10:00 ðŸ“… 2026-07-16 #Work",
          completed: true,
          lastSeen: "2026-07-17T00:00:00.000Z",
          notePath: "Calendar/My Calendar Events.md",
        },
      },
      timezone: "UTC",
      feeds: [{ id: "work", name: "Work", url: "https://calendar.example/work.ics", enabled: true, tags: "#Work" }],
    };
    mocks.requestUrl.mockResolvedValue({
      status: 200,
      text: [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:sync-test",
        "SUMMARY:Safe update",
        "DTSTART:20260716T090000Z",
        "DTEND:20260716T100000Z",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    });

    const result = await new CalendarTaskSyncEngine(app, () => settings).sync();

    expect(result.success).toBe(true);
    expect(content).toContain("## My Calendar Events\n- [ ] Safe update - Thursday - 09:00-10:00");
    expect(content).not.toContain("- [x] Safe update");
    expect(settings.syncCache["work:sync-test:2026-07-16T09:00:00Z"]?.completed).toBe(false);
  });

  it("migrates completed classic tasks into the one chronological list", async () => {
    let content = [
      "## My Calendar Events",
      "",
      "## Completed Calendar Tasks",
      "- [x] Safe update - Thursday - 09:00-10:00 #Work ðŸ“… 2026-07-16 âœ… 2026-07-17",
      "",
    ].join("\n");
    const file = new TFile();
    Object.assign(file, { path: "Calendar/My Calendar Events.md" });
    const app = {
      workspace: { getLeavesOfType: vi.fn(() => []) },
      vault: {
        getAbstractFileByPath: vi.fn(() => file),
        process: vi.fn(async (_file: TFile, update: (value: string) => string) => {
          content = update(content);
          return content;
        }),
      },
    } as unknown as App;
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS,
      taskLayout: "chronological",
      syncCache: {},
      timezone: "UTC",
      feeds: [{ id: "work", name: "Work", url: "https://calendar.example/work.ics", enabled: true, tags: "#Work" }],
    };
    mocks.requestUrl.mockResolvedValue({
      status: 200,
      text: [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:sync-test",
        "SUMMARY:Safe update",
        "DTSTART:20260716T090000Z",
        "DTEND:20260716T100000Z",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    });

    const result = await new CalendarTaskSyncEngine(app, () => settings).sync();

    expect(result.success).toBe(true);
    expect(content).toContain("## My Calendar Events\n- [x] Safe update - Thursday - 09:00-10:00");
    expect(content).not.toContain("## Completed Calendar Tasks");
    expect(Object.values(settings.syncCache)).toHaveLength(1);
    expect(settings.syncCache["work:sync-test:2026-07-16T09:00:00Z"]?.completed).toBe(true);
  });

  it("reopens completed tasks through the engine action", async () => {
    const calendarMarker = String.fromCodePoint(0x1f4c5);
    const doneMarker = String.fromCodePoint(0x2705);
    let content = [
      "## My Calendar Events",
      "",
      "## Completed Calendar Tasks",
      `- [x] Accidental tick - Sunday - 09:00-10:00 ${calendarMarker} 2026-07-12 ${doneMarker} 2026-07-12`,
      `- [x] Properly done - Monday - 09:00-10:00 ${calendarMarker} 2026-07-13 ${doneMarker} 2026-07-01`,
      "",
    ].join("\n");
    const file = new TFile();
    Object.assign(file, { path: "Calendar/My Calendar Events.md" });
    const app = {
      workspace: { getLeavesOfType: vi.fn(() => []) },
      vault: {
        getAbstractFileByPath: vi.fn(() => file),
        process: vi.fn(async (_file: TFile, update: (value: string) => string) => {
          content = update(content);
          return content;
        }),
      },
    } as unknown as App;
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS,
      timezone: "UTC",
      feeds: [{ id: "work", name: "Work", url: "https://calendar.example/work.ics", enabled: true }],
      syncCache: {
        accidental: {
          key: "accidental",
          rendered: `- [x] Accidental tick - Sunday - 09:00-10:00 ${calendarMarker} 2026-07-12 ${doneMarker} 2026-07-12`,
          completed: true,
          lastSeen: "2026-07-12T00:00:00.000Z",
          notePath: "Calendar/My Calendar Events.md",
        },
        done: {
          key: "done",
          rendered: `- [x] Properly done - Monday - 09:00-10:00 ${calendarMarker} 2026-07-13 ${doneMarker} 2026-07-01`,
          completed: true,
          lastSeen: "2026-07-12T00:00:00.000Z",
          notePath: "Calendar/My Calendar Events.md",
        },
      },
    };

    const result = await new CalendarTaskSyncEngine(app, () => settings).reopenCompletedCalendarTasks("all");

    expect(result.affectedCount).toBe(2);
    expect(content).toContain(`## My Calendar Events\n- [ ] Accidental tick - Sunday - 09:00-10:00 ${calendarMarker} 2026-07-12`);
    expect(content).toContain("## Completed Calendar Tasks\n");
    expect(settings.syncCache.accidental).toBeUndefined();
    expect(settings.syncCache.done).toBeUndefined();
  });

  it("prunes old sync cache entries unless retention is set to keep history", () => {
    const cache = {
      old: {
        key: "old",
        rendered: "- [ ] Old",
        lastSeen: "2020-01-01T00:00:00.000Z",
      },
      fresh: {
        key: "fresh",
        rendered: "- [ ] Fresh",
        lastSeen: "2026-07-12T00:00:00.000Z",
      },
    };
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS,
      syncCacheRetentionDays: 365,
    };

    expect(pruneSyncCache(cache, settings, new Date("2026-07-12T12:00:00.000Z"))).toEqual({
      fresh: cache.fresh,
    });
    expect(pruneSyncCache(cache, { ...settings, syncCacheRetentionDays: 0 }, new Date("2026-07-12T12:00:00.000Z"))).toEqual(cache);
  });

  it("creates configured wikilink folders before writing linked event tasks", async () => {
    let content = "## My Calendar Events\n";
    const file = new TFile();
    Object.assign(file, { path: "Calendar/My Calendar Events.md" });
    const createFolder = vi.fn(async () => undefined);
    const app = {
      workspace: { getLeavesOfType: vi.fn(() => []) },
      vault: {
        getAbstractFileByPath: vi.fn((path: string) => path === "Calendar/My Calendar Events.md" ? file : null),
        createFolder,
        process: vi.fn(async (_file: TFile, update: (value: string) => string) => {
          content = update(content);
          return content;
        }),
      },
    } as unknown as App;
    const settings: CalendarTaskSyncSettings = {
      ...DEFAULT_SETTINGS,
      syncCache: {},
      timezone: "UTC",
      feeds: [{
        id: "work",
        name: "Work",
        url: "https://calendar.example/work.ics",
        enabled: true,
        wikilinksEnabled: true,
        wikilinkDisplayMode: "alias",
        wikilinkPrefixFormat: "yyMMdd - ",
        wikilinkFolder: "Calendar Events/Work",
      }],
    };
    mocks.requestUrl.mockResolvedValue({
      status: 200,
      text: [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:sync-test",
        "SUMMARY:Safe update",
        "DTSTART:20260716T090000Z",
        "DTEND:20260716T100000Z",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    });

    const result = await new CalendarTaskSyncEngine(app, () => settings).sync();

    expect(result.success).toBe(true);
    expect(createFolder).toHaveBeenCalledWith("Calendar Events");
    expect(createFolder).toHaveBeenCalledWith("Calendar Events/Work");
    expect(content).toContain("[[Calendar Events/Work/260716 - Safe update|Safe update]]");
  });
});
