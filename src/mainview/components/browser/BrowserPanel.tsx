import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Bot, ExternalLink, Eye, FlaskConical, Globe, Loader2, Plus, RotateCw, ShieldCheck, Smartphone, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ContextMenu, type ContextMenuItem } from "@/components/ui/context-menu";
import { hasDialogKeyboard } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Tooltip } from "@/components/ui/tooltip";
import { api } from "@/lib/api";
import { type BrowserLine, lastTab, openBrowserLine, useBrowserInWindow, useLinks } from "@/lib/browser";
import { updateCrew } from "@/lib/crews";
import { isImeKey } from "@/lib/ime-key";
import { writeWhenRead } from "@/lib/copy-later";
import { useMessageTarget } from "@/lib/message-target";
import { isWritingOutside } from "@/lib/text-entry";
import { isMacPlatform } from "@/lib/platform";
import { cn } from "@/lib/utils";
import {
  addressFrom, type BrowserAsk, type BrowserClientMessage, type BrowserDownload, browserOwnerKey, type BrowserOwner, type BrowserPin, type BrowserProfile, type BrowserServerMessage, type BrowserTab, INCOGNITO, MAIN_PROFILE, problemText, shownAddress, tabLabel, TEST_PROFILE,
  unpackBrowserFrame,
} from "../../../shared/browser.ts";
import { type DefaultDevices, type DeviceId, type DeviceSettings, type DevicesFound, type DevicesInUse, platformOf, type ToolDownload } from "../../../shared/device.ts";
import { BrowserOffer, OldBrowser, ToolOffer } from "./BrowserOffer";
import { DeviceBar, DeviceList } from "./Devices";
import { nextOption, PageChoice, PageDialog } from "./PageAsk";
import { CommentButton, type CommentHandle, PageComment } from "./PageComment";
import { PagePins } from "./PagePins";
import { fitDevice, fitPage, fitStyle, type PageHandle, type PageSize, PageView } from "./PageView";
import { ProfileAvatar, ProfileButton, profileName } from "./Profiles";
import { ProfilesDialog } from "./ProfilesDialog";
import { stripMenu, tabMenu } from "./tab-menu";

interface Props {
  owner: BrowserOwner;
  /** The project that has the default profile. */
  crewId: string | null;
  /** Nobody sees it while something covers it: its page is then not filmed. */
  active: boolean;
  /** It is the one in the window (`BrowserWindow`), which covers the others. */
  inWindow?: boolean;
  onClose: () => void;
}

/** In a panel narrower than this, the address needs the room more than the name of the profile, and the buttons of a device more than its system. */
const NAMED_FROM = 420;
const COMMAND = isMacPlatform() ? "⌘" : "Ctrl+";
const failed = (e: unknown) => void toast.error(e instanceof Error ? e.message : String(e));

/**
 * Agetor's own browser (docs/architecture/browser.md#the-panel): tabs, an
 * address and the page, which a Chrome without a window draws in the core.
 * Mount it under a key of its owner.
 */
export function BrowserPanel({ owner, crewId, active: uncovered, inWindow = false, onClose }: Props) {
  const key = browserOwnerKey(owner);
  const covered = useBrowserInWindow() !== null && !inWindow;
  const active = uncovered && !covered;
  // The same one for as long as the panel lives, whatever its parent hands down on each of its renders.
  const [theOwner] = useState(owner);
  const pageId = useId();
  const line = useRef<BrowserLine | null>(null);
  const page = useRef<PageHandle | null>(null);
  const address = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLButtonElement>(null);
  const [ready, setReady] = useState(false);
  /** Null until the core has said which there are. */
  const [tabs, setTabs] = useState<BrowserTab[] | null>(null);
  /** Null is the page of a new tab, which the core has no tab for until it has an address. */
  const [shown, setShown] = useState<string | null>(null);
  /** Beside which tab the new one goes. Null: at the end. */
  const [after, setAfter] = useState<string | null>(null);
  /** How often the user asked for a new tab. */
  const [asked, setAsked] = useState(0);
  const [canReopen, setCanReopen] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; items: ContextMenuItem[] } | null>(null);
  const [size, setSize] = useState<PageSize | null>(null);
  const [cursor, setCursor] = useState("default");
  const [ask, setAsk] = useState<BrowserAsk | null>(null);
  const [option, setOption] = useState(0);
  const [drawn, setDrawn] = useState<string | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [inAddress, setInAddress] = useState(false);
  const [{ profiles, standard, devices: ownDevices }, setProfiles] = useState<{ profiles: BrowserProfile[]; standard: string; devices: DefaultDevices }>({ profiles: [], standard: MAIN_PROFILE, devices: {} });
  /** What the new tab is to have in place of the default. */
  const [picked, setPicked] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"list" | "new" | null>(null);
  const [download, setDownload] = useState<BrowserDownload | null>(null);
  const panel = useRef<HTMLElement>(null);
  const target = useMessageTarget(key);
  const [commenting, setCommenting] = useState(false);
  const comment = useRef<CommentHandle | null>(null);
  /** What agents pinned on the shown page. */
  const [pins, setPins] = useState<BrowserPin[]>([]);
  /** The phones and tablets there are, once the core has said it. */
  const [tool, setTool] = useState<ToolDownload>({ progress: null, failed: null });
  const [devices, setDevices] = useState<{ found: DevicesFound[]; use: DevicesInUse } | null>(null);
  /** How the shown device is set. */
  const [settings, setSettings] = useState<DeviceSettings | null>(null);

  const send = useCallback((m: BrowserClientMessage) => line.current?.send(m), []);
  const show = useCallback((id: string | null) => {
    lastTab.set(key, id);
    setShown(id);
    setAfter(null);
    setTyped(null);
    setPicked(null);
    setCursor("default");
    setCommenting(false);
    setSettings(null);
  }, [key]);
  const tab = tabs?.find((t) => t.id === shown) ?? null;
  const device = tab?.device ?? null;
  const next = picked === INCOGNITO || profiles.some((p) => p.id === picked) ? picked! : standard;

  const onMessage = useRef<(m: BrowserServerMessage) => void>(() => {});
  onMessage.current = (m) => {
    switch (m.t) {
      case "tabs": {
        setTabs(m.tabs);
        setCanReopen(m.canReopen);
        const last = lastTab.get(key);
        if (tabs === null) show(m.tabs.some((t) => t.id === last) ? last! : m.tabs.at(-1)?.id ?? null);
        return;
      }
      case "shown":
        return show(m.tab);
      case "profiles":
        return setProfiles(m);
      case "download":
        return setDownload(m.download);
      case "tool":
        return setTool(m.download);
      case "devices":
        return setDevices(m);
      case "settings":
        return setSettings(m.settings);
      case "cursor":
        return setCursor(m.cursor);
      case "copied":
        copied.current?.(m.text);
        return void (copied.current = null);
      case "pointed":
      case "picked":
        return comment.current?.receive(m);
      case "pins":
        return setPins(m.pins);
      case "ask":
        setAsk(m.ask);
        if (m.ask?.kind === "choose") setOption(Math.max(0, m.ask.options.findIndex((o) => o.selected)));
        if (m.ask?.kind === "files") {
          const { id, multiple } = m.ask;
          api.pickRefs("files").then(
            (refs) => send({ t: "answer", ask: id, paths: refs.map((r) => r.path).slice(0, multiple ? undefined : 1) }),
            (e) => {
              send({ t: "answer", ask: id });
              failed(e);
            },
          );
        }
        return;
      case "notice": {
        const { url } = m;
        toast(m.text, url ? { action: { label: "Open in your browser", onClick: () => void api.openExternal(url).catch(failed) } } : undefined);
      }
    }
  };
  /** Takes the selected text once the core has read it. */
  const copied = useRef<((text: string) => void) | null>(null);
  const copy = (cut: boolean) => {
    copied.current?.("");
    const text = new Promise<string>((resolve) => (copied.current = resolve));
    send({ t: "copy", cut: false });
    // It is taken out only when it is in the clipboard. The core answers that with the text again, which nobody waits for.
    void writeWhenRead(text).then((written) => written && cut && send({ t: "copy", cut: true }), failed);
  };
  const shownNow = useRef(shown);
  shownNow.current = shown;
  useEffect(() => {
    const opened = openBrowserLine(theOwner, {
      onReady: setReady,
      onMessage: (m) => onMessage.current(m),
      onFrame: (data) => {
        const frame = unpackBrowserFrame(data);
        const done = () => opened.send({ t: "drawn" });
        if (frame.tab !== shownNow.current) return done();
        void page.current?.draw(frame).then(() => setDrawn(frame.tab)).catch(() => {}).then(done);
      },
    });
    line.current = opened;
    return () => opened.close();
  }, [theOwner]);

  // Not before the tabs are known: the last one shown would come over the link's.
  useLinks(key, ready && tabs !== null && !covered, (link) => send({ t: "open", ...link }));

  // Which page, and how large it is here. An empty answer to `shown` also stops the one before.
  useEffect(() => {
    if (ready && size) send({ t: "show", tab: active ? shown : null, ...size });
  }, [ready, active, shown, size, send]);
  useEffect(() => {
    page.current?.clear();
    setDrawn(null);
  }, [shown]);
  // Its tab can go while something covers the panel. The core has none shown then, so nobody says which is next.
  useEffect(() => {
    if (!active && tabs !== null && shown !== null && !tabs.some((t) => t.id === shown)) show(tabs.at(-1)?.id ?? null);
  }, [active, tabs, shown, show]);
  const empty = tabs !== null && shown === null;
  useEffect(() => {
    // An agent can close the last tab while the user writes elsewhere.
    // In the window a link is on its way, and until the user goes to the page an Escape closes it again.
    // A dialog that is still open keeps the keyboard.
    if (empty && active && !inWindow && hasDialogKeyboard(panel.current!) && !isWritingOutside(panel.current)) address.current?.focus();
  }, [empty, active, inWindow]);
  // Once the menu it was chosen in is closed, which gives the keyboard back to where it was.
  useEffect(() => {
    if (asked > 0) address.current?.focus();
  }, [asked]);
  // Its page lists them, as they are now.
  useEffect(() => {
    if (empty && active && ready) send({ t: "devices" });
  }, [empty, active, ready, send]);

  // Before the next key, which would otherwise be selected with the rest.
  useLayoutEffect(() => {
    if (inAddress) address.current?.select();
  }, [inAddress]);

  const go = (text: string) => {
    const url = addressFrom(text);
    if (!url) {
      if (text.trim()) toast.error("Only pages on the web, http or https, open here.");
      return;
    }
    send(tab ? { t: "go", tab: tab.id, url } : { t: "open", url, profile: next, after: after ?? undefined });
    setTyped(null);
    page.current?.focus();
  };
  const openDevice = (to: string | null, device: DeviceId, fresh: boolean) => send({ t: "device", tab: to, device, fresh, after: after ?? undefined });
  const pickProfile = (id: string) => {
    if (!tab) {
      setPicked(id);
      address.current?.focus();
    } else if (id !== tab.profile) send({ t: "profile", tab: tab.id, profile: id });
  };
  const newTab = (beside: string | null) => {
    show(null);
    setAfter(beside);
    setAsked((n) => n + 1);
  };
  const openOutside = (url: string) => void api.openExternal(url).catch(failed);
  const actions = { newTab, send, openOutside, canReopen };
  const openMenu = (e: React.MouseEvent, items: ContextMenuItem[]) => {
    e.preventDefault();
    e.stopPropagation();
    // The menu key has no place of its own.
    const { left, bottom } = e.currentTarget.getBoundingClientRect();
    setMenu({ ...(e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : { x: left, y: bottom }), items });
  };
  const move = (to: "back" | "forward" | "reload" | "stop") => tab && send({ t: "history", tab: tab.id, to });
  const pick = (index: number) => {
    if (ask?.kind !== "choose") return;
    send({ t: "answer", ask: ask.id, choice: [index] });
    page.current?.focus();
  };
  const onKeyFirst = (e: KeyboardEvent): boolean => {
    if (ask?.kind !== "choose" || isImeKey(e)) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") setOption((at) => nextOption(ask.options, at, e.key === "ArrowDown" ? 1 : -1));
    else if (e.key === "Enter" || e.key === " ") pick(option);
    else if (e.key === "Escape" || e.key === "Tab") send({ t: "answer", ask: ask.id });
    return true;
  };

  const problem = tab?.problem ? problemText(tab.problem, tab.url) : null;
  const site = tab && URL.canParse(tab.url) ? new URL(tab.url).host : "This page";
  const waiting = tab !== null && (device !== null || tab.url !== "") && !problem && drawn !== tab.id;
  /** A test has the page: the user only watches. */
  const tested = tab?.profile === TEST_PROFILE;
  const fit = tab?.size && size ? (device ? fitDevice : fitPage)(tab.size, size) : null;
  // Incognito keeps nothing that a window could go on with.
  const canGoToWindow = tab !== null && !device && !tested && tab.url !== "" && tab.profile !== INCOGNITO && tab.problem?.kind !== "window";
  const toWindow = () => tab && send({ t: "window", tab: tab.id, open: true });
  const uncommentable = inWindow ? "Comment on it beside its task: close this window and open the browser there." : tested ? "A test has this page. Comment on it when the test is over, in the Tests tab." : tab?.size && !device ? "Fit the page to the panel first" : !target ? "Nobody here takes comments. Open the browser of a task." : target.blocked ?? (!tab || problem || waiting ? "Open a page first" : device && device.power !== "on" ? "It is still starting" : ask ? "Answer the page first" : null);
  const comments = commenting && uncommentable === null && size !== null;
  const stopCommenting = () => {
    setCommenting(false);
    page.current?.focus();
  };
  const commentButton = (
    <CommentButton
      page={device ? "screen" : "page"}
      on={comments}
      blocked={uncommentable}
      onToggle={() => (comments ? stopCommenting() : setCommenting(true))}
      onDrag={(e, end) => {
        setCommenting(true);
        comment.current?.drag(e, end);
      }}
    />
  );

  /** The new tab, which the core has none for yet. */
  const unopened = empty && tabs.length > 0 && (
    <span className="flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2 text-xs">
      {marked(profiles, next) && <ProfileAvatar profiles={profiles} id={next} />}
      New tab
    </span>
  );

  return (
    <section ref={panel} aria-label="Browser" data-testid="browser-panel" className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-card">
      <div data-testid="browser-tabs" onContextMenu={(e) => openMenu(e, stripMenu(actions))} className="flex h-9 shrink-0 items-center gap-1 border-b border-border/60 bg-muted/30 px-1.5">
        <div role="tablist" aria-label="Pages" className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none]">
          {tabs?.map((t) => (
            <Fragment key={t.id}>
              <TabButton tab={t} profiles={profiles} on={t.id === shown} controls={pageId} onShow={() => show(t.id)} onClose={() => send({ t: "close", tab: t.id })} onMenu={(e) => openMenu(e, tabMenu(t, tabs, actions))} />
              {t.id === after && unopened}
            </Fragment>
          ))}
          {!tabs?.some((t) => t.id === after) && unopened}
        </div>
        <Tooltip label="New tab">
          <Button size="icon" variant="ghost" className="size-7 shrink-0" aria-label="New tab" data-testid="browser-new-tab" onClick={() => newTab(null)}>
            <Plus className="size-3.5" />
          </Button>
        </Tooltip>
        <span className="flex-1" />
        <Tooltip align="end" label="Close the browser. Its tabs stay.">
          <Button size="icon" variant="ghost" className="size-7 shrink-0" aria-label="Close the browser" data-testid="browser-close" onClick={onClose}>
            <X className="size-3.5" />
          </Button>
        </Tooltip>
      </div>
      <div className="relative flex shrink-0 items-center gap-1 border-b border-border/60 px-1.5 py-1.5">
        {device ? (
          <DeviceBar
            device={device}
            wide={size !== null && size.width >= NAMED_FROM}
            found={devices?.found ?? null}
            standard={ownDevices}
            onStandard={crewId === null ? null : (id) => void updateCrew(crewId, { devices: { [platformOf(id)]: id } }).catch(failed)}
            onLook={() => send({ t: "devices" })}
            onPick={(id, fresh) => openDevice(tab!.id, id, fresh)}
            settings={settings}
            onSet={(change) => send({ t: "set", change })}
            onPress={(button) => {
              send({ t: "press", button });
              page.current?.focus();
            }}
            picker={picker}
            comment={commentButton}
          />
        ) : (
          <>
            <Tooltip label="Back">
              <Button size="icon" variant="ghost" className="size-7 shrink-0" aria-label="Back" blocked={!tab?.canGoBack} onClick={() => move("back")}><ArrowLeft className="size-4" /></Button>
            </Tooltip>
            <Tooltip label="Forward">
              <Button size="icon" variant="ghost" className="size-7 shrink-0" aria-label="Forward" blocked={!tab?.canGoForward} onClick={() => move("forward")}><ArrowRight className="size-4" /></Button>
            </Tooltip>
            <Tooltip label={tab?.loading ? "Stop loading" : `Reload (${COMMAND}R)`}>
              <Button size="icon" variant="ghost" className="size-7 shrink-0" aria-label={tab?.loading ? "Stop loading" : "Reload"} blocked={!tab?.url || tested} onClick={() => move(tab?.loading ? "stop" : "reload")}>
                {tab?.loading ? <X className="size-4" /> : <RotateCw className="size-3.5" />}
              </Button>
            </Tooltip>
            <Input
              ref={address}
              aria-label="Address"
              data-testid="browser-address"
              className="mx-1 h-7 min-w-0 flex-1 px-2 text-xs"
              placeholder="Type an address or search"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              readOnly={tested}
              value={typed ?? (tab ? shownAddress(tab.url) : "")}
              onChange={(e) => setTyped(e.target.value)}
              onFocus={() => {
                // The whole address, so that it can be copied and pasted elsewhere.
                if (tab && typed === null) setTyped(tab.url);
                setInAddress(true);
              }}
              onBlur={() => {
                setInAddress(false);
                if (tab && typed === tab.url) setTyped(null);
              }}
              onMouseDown={(e) => {
                // The first click takes all of it. The next one puts the caret.
                if (inAddress) return;
                e.preventDefault();
                e.currentTarget.focus();
              }}
              onKeyDown={(e) => {
                if (isImeKey(e)) return;
                if (e.key === "Enter") go(e.currentTarget.value);
                else if (e.key === "Escape" && tab) {
                  setTyped(null);
                  page.current?.focus();
                } else return;
                e.preventDefault();
              }}
            />
            {profiles.length > 0 && !tested && (
              <ProfileButton
                profiles={profiles}
                current={tab?.profile ?? next}
                standard={standard}
                named={size !== null && size.width >= NAMED_FROM}
                onPick={pickProfile}
                onStandard={crewId === null ? null : (id) => void updateCrew(crewId, { browserProfile: id === MAIN_PROFILE ? null : id }).catch(failed)}
                onWindow={canGoToWindow ? toWindow : null}
                onNew={() => setDialog("new")}
                onManage={() => setDialog("list")}
              />
            )}
            {commentButton}
            <Tooltip align="end" label="Open in your browser">
              <Button size="icon" variant="ghost" className="size-7 shrink-0" aria-label="Open in your browser" blocked={!tab?.url} onClick={() => tab && openOutside(tab.url)}>
                <ExternalLink className="size-3.5" />
              </Button>
            </Tooltip>
            {tab?.loading && <div aria-hidden className="absolute inset-x-0 -bottom-px h-0.5 animate-pulse bg-info" />}
          </>
        )}
      </div>
      {download?.offer === "old" && <OldBrowser download={download} onDownload={() => send({ t: "download" })} />}
      {tested && (
        <div data-testid="browser-tested" className="flex h-7 shrink-0 items-center gap-2 border-b border-border/60 bg-muted/30 px-2.5 text-2xs text-muted-foreground">
          <FlaskConical className="size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 truncate">A test runs here{tab.size && `, at ${tab.size.width} × ${tab.size.height}`}. You can watch it.</span>
        </div>
      )}
      {tab?.checksHuman && !problem && (
        <div data-testid="browser-check" className="flex shrink-0 items-center gap-3 border-b border-border/60 bg-warning/10 px-3 py-1.5 text-xs">
          <ShieldCheck className="size-3.5 shrink-0 text-warning" aria-hidden />
          <p className="min-w-0 flex-1">
            {canGoToWindow ? "This site wants to know that you are human. If it keeps asking here, pass the check in a Chrome window and come back." : "This site wants to know that you are human. If it keeps asking, choose a profile instead of Incognito: its pages can also open in a Chrome window."}
          </p>
          {canGoToWindow && <Button size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={toWindow}>Open in a window</Button>}
        </div>
      )}
      {tab?.size && !tested && !device && !problem && (
        <div data-testid="browser-size" className="flex h-7 shrink-0 items-center gap-2 border-b border-border/60 bg-muted/30 px-2.5 text-2xs text-muted-foreground">
          <Bot className="size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 truncate">An agent keeps this page at {tab.size.width} × {tab.size.height}</span>
          <Button size="sm" variant="ghost" className="ml-auto h-5 px-1.5 text-2xs" onClick={() => send({ t: "fit", tab: tab.id })}>Fit to panel</Button>
        </div>
      )}
      <div id={pageId} role="tabpanel" aria-label={tab ? tabLabel(tab) : "New tab"} className="relative min-h-0 flex-1 overflow-hidden">
        <PageView
          handle={page}
          label={tab ? tabLabel(tab) : "New tab"}
          cursor={cursor}
          fit={fit}
          hidden={!tab || problem !== null || drawn !== tab.id}
          send={send}
          onCopy={copy}
          onSize={setSize}
          onKeyFirst={onKeyFirst}
          onShortcut={(s) => {
            if (device) return s === "address" ? picker.current?.focus() : s === "back" ? send({ t: "press", button: "back" }) : undefined;
            if (s === "address") address.current?.focus();
            else move(s);
          }}
          round={device !== null}
        />
        {!comments && !waiting && !problem && pins.length > 0 && size && (
          <PagePins pins={pins} page={tab?.size ?? size} fit={fit} onRemove={(id) => send({ t: "unpin", id })} />
        )}
        {comments && <PageComment key={device?.landscape ? "on its side" : "upright"} handle={comment} target={target!} size={(device && tab!.size) || size} fit={device && fit} still={device && (() => page.current!.still())} send={send} onLeave={stopCommenting} />}
        {empty && (
          <Middle>
            <Globe className="size-6 text-muted-foreground" aria-hidden />
            <p className="text-sm font-medium">Look at a page here</p>
            <p className="max-w-xs text-xs text-muted-foreground">
              {next === INCOGNITO ? "Incognito starts signed out and forgets everything when you close the tab. Type an address above." : "Type an address above, like localhost:5173 for an app that runs on this computer."}
            </p>
            {devices && devices.found.length > 0 && (
              <DeviceList {...devices} standard={ownDevices} onOpen={(id, fresh) => openDevice(null, id, fresh)} onLimit={(limit) => send({ t: "deviceLimit", limit })} />
            )}
          </Middle>
        )}
        {(tabs === null || waiting) && (
          <Middle>
            <Loader2 className="size-5 animate-spin text-muted-foreground" aria-hidden />
            <p role="status" className="text-xs text-muted-foreground">{tabs === null || !ready ? "Opening the browser…" : device ? `Starting ${device.name}. This can take a minute or two.` : "Loading…"}</p>
          </Middle>
        )}
        {tab?.problem?.kind === "no-browser" && download?.offer === "missing" && (
          <Middle testId="browser-problem">
            <BrowserOffer download={download} onDownload={() => send({ t: "download" })} onAgain={() => move("reload")} />
          </Middle>
        )}
        {tab?.problem?.kind === "tool" && (
          <Middle testId="browser-problem">
            <ToolOffer tool={tab.problem.tool} download={tool} onDownload={() => send({ t: "getTool" })} />
          </Middle>
        )}
        {tab && problem && tab.problem?.kind !== "tool" && !(tab.problem?.kind === "no-browser" && download?.offer === "missing") && (
          <Middle testId="browser-problem">
            <p className="text-sm font-medium">{problem.title}</p>
            <p className="max-w-sm break-words text-xs text-muted-foreground">{problem.text}</p>
            <div className="mt-2 flex gap-2">
              {tab.problem?.kind === "window" ? (
                <Button size="sm" onClick={() => send({ t: "window", tab: tab.id, open: false })}>Continue here</Button>
              ) : (
                <Button size="sm" variant="outline" onClick={() => move("reload")}>Try again</Button>
              )}
              {tab.problem?.kind === "certificate" && <Button size="sm" variant="outline" onClick={() => send({ t: "trust", tab: tab.id })}>Open it anyway</Button>}
            </div>
            {problem.code && <p className="mt-1 font-mono text-3xs text-muted-foreground">{problem.code}</p>}
          </Middle>
        )}
        {ask?.kind === "choose" && (
          <div style={fitStyle(fit) && { ...fitStyle(fit), ...tab?.size }}>
            <PageChoice key={ask.id} ask={ask} at={option} onAt={setOption} onPick={pick} />
          </div>
        )}
        {ask?.kind === "dialog" && (
          <PageDialog
            key={ask.id}
            ask={ask}
            site={site}
            onAnswer={(accept, text) => {
              send({ t: "answer", ask: ask.id, accept, text });
              page.current?.focus();
            }}
          />
        )}
      </div>
      <ContextMenu open={menu !== null} x={menu?.x ?? 0} y={menu?.y ?? 0} items={menu?.items ?? []} onClose={() => setMenu(null)} label="Tab" testId="browser-tab-menu" />
      {dialog && (
        <ProfilesDialog
          profiles={profiles}
          start={dialog}
          onClose={() => setDialog(null)}
          onMade={(made) => {
            if (dialog !== "new") return;
            // The core's own word of it can come after this.
            setProfiles((p) => ({ ...p, profiles: [...p.profiles.filter((x) => x.id !== made.id), made] }));
            pickProfile(made.id);
          }}
        />
      )}
    </section>
  );
}

/** With one profile, only incognito has to be told apart. */
const marked = (profiles: BrowserProfile[], id: string): boolean => profiles.length > 1 || id === INCOGNITO;

function Middle({ testId, children }: { testId?: string; children: React.ReactNode }) {
  return <div data-testid={testId} className="absolute inset-0 flex flex-col items-center justify-center gap-2 overflow-y-auto bg-card p-6 text-center">{children}</div>;
}

function TabButton({ tab, profiles, on, controls, onShow, onClose, onMenu }: { tab: BrowserTab; profiles: BrowserProfile[]; on: boolean; controls: string; onShow: () => void; onClose: () => void; onMenu: (e: React.MouseEvent) => void }) {
  const label = tabLabel(tab);
  const tested = tab.profile === TEST_PROFILE;
  return (
    <div
      className={cn("group flex h-7 w-40 min-w-16 shrink items-center rounded-md border text-xs", on ? "border-border bg-background" : "border-transparent text-muted-foreground hover:bg-accent")}
      onAuxClick={(e) => e.button === 1 && onClose()}
      onContextMenu={onMenu}
    >
      <button type="button" role="tab" aria-selected={on} aria-controls={controls} title={tab.device ? `${label}\n${tab.device.os}` : `${label}\n${tab.url}\n${tested ? "A test runs here" : `Profile: ${profileName(profiles, tab.profile)}`}`} data-testid="browser-tab" onClick={onShow} className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md pl-2 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring">
        {tab.loading ? <Loader2 className="size-4 shrink-0 animate-spin p-0.5" aria-hidden /> : tab.device ? <Smartphone className="size-3.5 shrink-0" aria-hidden /> : tested ? <FlaskConical className="size-3.5 shrink-0" aria-hidden /> : marked(profiles, tab.profile) && <ProfileAvatar profiles={profiles} id={tab.profile} />}
        <span className="truncate">{label}</span>
        {tab.recording && <span role="img" aria-label="An agent makes a video of it" title="An agent makes a video of it" className="size-2 shrink-0 animate-pulse rounded-full bg-danger" />}
        {tab.agents && <Bot className="size-3 shrink-0 text-muted-foreground" aria-label="Opened by an agent" />}
        {tab.phone && <span role="img" aria-label={`${tab.phone} looks at it`} title={`${tab.phone} looks at it`} data-testid="browser-tab-phone" className="shrink-0 text-info"><Eye className="size-3" aria-hidden /></span>}
      </button>
      <button
        type="button"
        aria-label={`Close ${label}`}
        onClick={onClose}
        className={cn("mr-1 flex size-4 shrink-0 items-center justify-center rounded-sm hover:bg-muted focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring", !on && "opacity-0 group-hover:opacity-100")}
      >
        <X className="size-3" aria-hidden />
      </button>
    </div>
  );
}
