"use client";
import { useEffect, useRef, useState } from "react";
import { motion } from "framer-motion";
import { Dialog } from "radix-ui";
import {
  Folder,
  FolderPlus,
  File,
  FileText,
  FileImage,
  FileVideo,
  Upload,
  LayoutGrid,
  List,
  Star,
  Trash2,
  Activity,
  Server,
  Search,
  PanelLeft,
  Sun,
  Moon,
  LogOut,
  MoreHorizontal,
  X,
  ChevronRight,
  HardDrive,
  CloudUpload,
  Check,
  ArrowUpDown,
  FolderUp,
} from "lucide-react";
import { Button } from "../../../packages/ui/button";
import { Entry, visible } from "../../../packages/shared";
import Login, { Logo } from "./login";
import { api, receive, save, upload, dropped } from "./transfer";
const bytes = (n: number) =>
  n < 1024
    ? n + " B"
    : n < 1048576
      ? (n / 1024).toFixed(1) + " KB"
      : n < 1073741824
        ? (n / 1048576).toFixed(1) + " MB"
        : (n / 1073741824).toFixed(2) + " GB";
const date = (n: number) =>
  new Date(n).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
const nav = [
  ["My files", HardDrive],
  ["Starred", Star],
  ["Trash", Trash2],
  ["Activity", Activity],
  ["Infrastructure", Server],
] as const;
function icon(n: Entry) {
  return n.folder ? (
    <Folder fill="#7ac9be" stroke="#43a99b" />
  ) : n.mime?.startsWith("image") ? (
    <FileImage color="#b46cbe" />
  ) : n.mime?.startsWith("video") ? (
    <FileVideo color="#e39152" />
  ) : n.mime?.startsWith("text") ? (
    <FileText color="#589ad7" />
  ) : (
    <File />
  );
}
export default function Home() {
  const [auth, login] = useState<boolean>(),
    [share, link] = useState(""),
    [dark, theme] = useState(false),
    [collapsed, collapse] = useState(false),
    [grid, view] = useState(false);
  const [drive, set] = useState<any>(),
    [tab, go] = useState(0),
    [parent, open] = useState(""),
    [q, search] = useState(""),
    [filter, limit] = useState("All types"),
    [sort, order] = useState("Name");
  const [error, err] = useState(""),
    [modal, display] = useState(""),
    [value, input] = useState(""),
    [extra, data] = useState<any>(),
    [selected, select] = useState<string[]>([]),
    [menu, context] = useState<any>(),
    [progress, report] = useState<[string, number]>(),
    [drag, dragging] = useState(false);
  const files = useRef<HTMLInputElement>(null),
    folders = useRef<HTMLInputElement>(null),
    target = useRef<string>(undefined),
    finder = useRef<HTMLInputElement>(null);
  const nodes: Entry[] = drive?.nodes || [],
    current = nodes.find((n) => n.id === selected[0]),
    path: Entry[] = [];
  for (
    let n = nodes.find((n) => n.id === parent);
    n && !path.includes(n);
    n = nodes.find((a) => a.id === n?.parent)
  )
    path.unshift(n);
  const accessible = new Set(nodes.filter((n) => !n.deleted).map((n) => n.id));
  const hierarchy = new Map(nodes.map((n) => [n.id, n.parent]));
  for (const id of accessible) {
    let p = hierarchy.get(id),
      depth = 0;
    while (p) {
      if (++depth > nodes.length || !accessible.has(p)) {
        accessible.delete(id);
        break;
      }
      p = hierarchy.get(p);
    }
  }
  const list = nodes
    .filter(
      (n) =>
        (tab === 2
          ? !!n.deleted
          : accessible.has(n.id) &&
            (tab === 1 ? n.star : q || parent === n.parent)) &&
        n.name.toLowerCase().includes(q.toLowerCase()) &&
        (filter === "All types" ||
          (filter === "Folders"
            ? n.folder
            : filter === "Files"
              ? !n.folder
              : n.mime?.startsWith(filter.toLowerCase()))),
    )
    .sort((a, b) =>
      sort === "Size"
        ? b.size - a.size
        : sort === "Modified"
          ? b.modified - a.modified
          : Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name),
    );
  async function refresh() {
    set(await api("drive"));
  }
  async function run(fn: () => Promise<unknown>) {
    err("");
    context(null);
    try {
      await fn();
    } catch (e: any) {
      err(e.message);
    } finally {
      report(undefined);
    }
  }
  function navigate(index: number, id = "") {
    go(index);
    open(id);
    select([]);
    search("");
    limit("All types");
    display("");
    if (innerWidth < 800) collapse(true);
  }
  function dialog(s: string, v = "") {
    context(null);
    input(v);
    display(s);
  }
  useEffect(() => {
    link(location.hash.slice(1));
    login(!!sessionStorage.token);
    theme(localStorage.theme === "dark");
    collapse(innerWidth < 800);
  }, []);
  useEffect(() => {
    if (auth && !share) void run(refresh);
  }, [auth, share]);
  useEffect(() => {
    if (tab < 3) return;
    let stopped = false;
    data(null);
    const update = () =>
      api(tab === 3 ? "activity" : "admin")
        .then((x) => {
          if (!stopped) data(x);
        })
        .catch((e) => err(e.message));
    void update();
    const timer = setInterval(update, 15000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [tab]);
  useEffect(() => {
    function keys(e: KeyboardEvent) {
      if (e.key === "Escape") {
        context(null);
        if (!modal) select([]);
      }
      if (
        !auth ||
        modal ||
        ["INPUT", "SELECT"].includes((e.target as HTMLElement).tagName)
      )
        return;
      if ((e.ctrlKey || e.metaKey) && e.key === "k") {
        e.preventDefault();
        dialog("Commands");
      }
      if (e.key === "/") {
        e.preventDefault();
        finder.current?.focus();
      }
      if (e.key === "Delete" && selected.length && tab !== 2)
        dialog("Move to trash");
      if ((e.metaKey || e.ctrlKey) && e.key === "a") {
        e.preventDefault();
        select(list.map((n) => n.id));
      }
    }
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  });
  function update(label: string, n: number) {
    report([label, n]);
  }
  async function send(items: { file?: File; path: string }[]) {
    const dirs = new Map([["", parent]]);
    const version = target.current;
    target.current = undefined;
    try {
      for (const item of items) {
        let dest = parent,
          key = "";
        for (const name of item.path.split("/").filter(Boolean)) {
          key += name + "/";
          if (!dirs.has(key)) {
            const dir =
              nodes.find(
                (n) =>
                  n.folder &&
                  n.name === name &&
                  n.parent === dest &&
                  !n.deleted,
              ) ||
              (await api("folders", {
                name,
                id: crypto.randomUUID(),
                parent: dest,
              }));
            dirs.set(key, dir.id);
          }
          dest = dirs.get(key)!;
        }
        if (item.file) await upload(item.file, dest, update, version);
      }
    } finally {
      await refresh();
    }
  }
  async function patch(body: any) {
    const ids = selected.slice();
    display("");
    select([]);
    try {
      for (const id of ids) await api("nodes/" + id, body, "PATCH");
    } finally {
      await refresh();
    }
  }
  async function download(n: Entry, preview = false) {
    const info = await api("nodes/" + n.id + "/download");
    const mime = n.mime || "";
    if (
      preview &&
      (!/^(image\/(jpeg|gif|webp|png|avif)|video\/(webm|mp4)|application\/pdf|text\/plain)$/.test(
        mime,
      ) ||
        n.size > 150000000)
    )
      throw Error("Preview unavailable. Use Download instead.");
    if (
      !preview &&
      n.size > 100 * 1024 * 1024 &&
      "showSaveFilePicker" in window
    ) {
      const handle = await (window as any).showSaveFilePicker({
        suggestedName: n.name,
      });
      const sink = await handle.createWritable();
      try {
        await receive(info, update, sink);
      } catch (e) {
        await sink.abort();
        throw e;
      }
      return;
    }
    const b = await receive(info, update);
    if (!preview) return save(b, n.name);
    data(
      mime === "text/plain"
        ? { text: await b.text() }
        : { url: URL.createObjectURL(b.slice(0, b.size, mime)), mime },
    );
    dialog("Preview", n.name);
  }
  function choose(n: Entry) {
    if (tab === 2) return;
    if (n.folder) navigate(0, n.id);
    else void run(() => download(n, true));
  }
  function pick(version?: string) {
    target.current = version;
    display("");
    files.current?.click();
  }
  const commands: Record<string, () => unknown> = {
    "New folder": () => dialog("New folder"),
    "Upload files": () => pick(),
    "Upload folder": () => folders.current?.click(),
    "Search files": () => finder.current?.focus(),
  };
  const actions: Record<string, () => unknown> =
    tab === 2
      ? { Restore: () => patch({ restore: true }) }
      : {
          ...(current && selected.length === 1
            ? {
                Open: () => choose(current),
                Rename: () => dialog("Rename", current.name),
                ...(current.folder
                  ? {}
                  : {
                      "Upload version": () => pick(current.id),
                      Versions: async () => {
                        data(await api("nodes/" + current.id + "/versions"));
                        dialog("Versions");
                      },
                      Share: () => dialog("Share"),
                    }),
              }
            : {}),
          Download: async () => {
            for (const n of nodes.filter(
              (n) => selected.includes(n.id) && !n.folder,
            ))
              await download(n);
          },
          [current?.star ? "Unstar" : "Star"]: () =>
            patch({ star: !current?.star }),
          Move: () => dialog("Move"),
          "Move to trash": () => dialog("Move to trash"),
        };
  function close() {
    if (modal === "Preview" && extra?.url) URL.revokeObjectURL(extra.url);
    display("");
  }
  if (auth === undefined) return <div className="skeleton" />;
  if (!auth || share) return <Login share={share} enter={() => login(true)} />;
  return (
    <div
      className={"shell " + (dark ? "dark " : "") + (collapsed ? "closed" : "")}
      onClick={() => context(null)}
      onDragOver={(e) => {
        e.preventDefault();
        dragging(true);
      }}
      onDrop={(e) => {
        e.preventDefault();
        dragging(false);
        void run(async () => send(await dropped(e.dataTransfer.items)));
      }}
    >
      <input
        hidden
        ref={files}
        type="file"
        multiple
        onChange={(e) => {
          const a = Array.from(e.target.files || []);
          e.target.value = "";
          void run(() => send(a.map((file) => ({ file, path: "" }))));
        }}
      />
      <input
        hidden
        ref={folders}
        type="file"
        multiple
        {...{ webkitdirectory: "" }}
        onChange={(e) => {
          const a = Array.from(e.target.files || []);
          e.target.value = "";
          void run(() =>
            send(
              a.map((file) => ({
                file,
                path: file.webkitRelativePath.slice(0, -file.name.length),
              })),
            ),
          );
        }}
      />
      <aside>
        <Logo />
        <Button onClick={() => pick()} disabled={!!progress}>
          <Upload /> Upload files
        </Button>
        <nav>
          {nav.map(([s, I], i) =>
            i === 4 && !drive?.admin ? null : (
              <button
                key={s}
                className={i === tab ? "active" : ""}
                onClick={() => navigate(i)}
              >
                <I />
                {s}
              </button>
            ),
          )}
        </nav>
        <footer>
          {drive && (
            <>
              <b>
                <HardDrive />
                Storage
              </b>
              <progress max={drive.quota} value={drive.used + drive.reserved} />
              <small>
                {bytes(drive.used)} of {bytes(drive.quota)} used
              </small>
              {drive.reserved > 0 && (
                <small>{bytes(drive.reserved)} reserved</small>
              )}
            </>
          )}
          <div>
            <i>{sessionStorage.email[0]}</i>
            <span>
              {sessionStorage.email}
              <small>
                {drive?.local ? "Local workspace" : "Cloud workspace"}
              </small>
            </span>
            <button
              title="Sign out"
              onClick={async () => {
                try {
                  await api("logout", {});
                } catch {
                  /* Always clear the local session even when offline. */
                }
                sessionStorage.clear();
                location.reload();
              }}
            >
              <LogOut />
            </button>
          </div>
        </footer>
      </aside>
      <main>
        <header>
          <button aria-label="Sidebar" onClick={() => collapse(!collapsed)}>
            <PanelLeft />
          </button>
          <div className="finder">
            <Search />
            <input
              ref={finder}
              value={q}
              placeholder="Search files and folders"
              onChange={(e) => {
                if (tab > 2) navigate(0);
                search(e.target.value);
                select([]);
              }}
            />
            <button title="Commands" onClick={() => dialog("Commands")}>
              Ctrl K
            </button>
          </div>
          <button
            title="Change theme"
            onClick={() => {
              localStorage.theme = dark ? "light" : "dark";
              theme(!dark);
            }}
          >
            {dark ? <Sun /> : <Moon />}
          </button>
        </header>
        <section>
          <div className="crumbs">
            <button onClick={() => navigate(tab)}>{nav[tab][0]}</button>
            {path.map((n) => (
              <span key={n.id}>
                <ChevronRight />
                <button onClick={() => navigate(0, n.id)}>{n.name}</button>
              </span>
            ))}
          </div>
          {tab < 2 && (
            <div className="tools">
              <Button variant="outline" onClick={() => dialog("New folder")}>
                <FolderPlus />
                New folder
              </Button>
              <Button
                variant="outline"
                onClick={() => folders.current?.click()}
              >
                <FolderUp />
                Upload folder
              </Button>
              <Button className="mobile" onClick={() => pick()}>
                <Upload />
                Upload
              </Button>
            </div>
          )}
          {tab < 3 && (
            <>
              <div className="toolbar">
                {selected.length ? (
                  <>
                    <button onClick={() => select([])}>
                      <X />
                      {selected.length} selected
                    </button>
                    {Object.keys(actions)
                      .filter((k) =>
                        [
                          "Download",
                          "Move",
                          "Restore",
                          "Move to trash",
                        ].includes(k),
                      )
                      .map((k) => (
                        <button
                          key={k}
                          onClick={() => run(async () => actions[k]())}
                        >
                          {k}
                        </button>
                      ))}
                  </>
                ) : (
                  <>
                    <select
                      aria-label="Filter"
                      value={filter}
                      onChange={(e) => limit(e.target.value)}
                    >
                      {[
                        "All types",
                        "Folders",
                        "Files",
                        "Image",
                        "Video",
                        "Text",
                      ].map((s) => (
                        <option key={s}>{s}</option>
                      ))}
                    </select>
                    <ArrowUpDown />
                    <select
                      aria-label="Sort"
                      value={sort}
                      onChange={(e) => order(e.target.value)}
                    >
                      {["Name", "Modified", "Size"].map((s) => (
                        <option key={s}>{s}</option>
                      ))}
                    </select>
                    <div className="switch">
                      <button
                        aria-label="List"
                        className={!grid ? "active" : ""}
                        onClick={() => view(false)}
                      >
                        <List />
                      </button>
                      <button
                        aria-label="Grid"
                        className={grid ? "active" : ""}
                        onClick={() => view(true)}
                      >
                        <LayoutGrid />
                      </button>
                    </div>
                  </>
                )}
              </div>
              {!drive ? (
                <div className="skeleton" />
              ) : !list.length ? (
                <div className="empty">
                  <CloudUpload />
                  <h2>
                    {q || filter !== "All types"
                      ? "No matches"
                      : tab === 2
                        ? "Trash is empty"
                        : tab === 1
                          ? "No starred items"
                          : "Your space is ready"}
                  </h2>
                  <p>
                    {tab === 2
                      ? "Items stay here for 30 days."
                      : tab === 1
                        ? "Star files to find them here."
                        : q
                          ? "Try a different search."
                          : "Drop files or folders here to get started."}
                  </p>
                  {tab === 0 && (
                    <Button onClick={() => pick()}>
                      <Upload />
                      Upload files
                    </Button>
                  )}
                </div>
              ) : (
                <div className={grid ? "tiles" : "rows"}>
                  {!grid && (
                    <div className="row head">
                      <input
                        aria-label="Select all"
                        type="checkbox"
                        checked={selected.length === list.length}
                        onChange={(e) =>
                          select(e.target.checked ? list.map((n) => n.id) : [])
                        }
                      />
                      <span>Name</span>
                      <span>Modified</span>
                      <span>Size</span>
                    </div>
                  )}
                  {list.map((n) => {
                    const checked = selected.includes(n.id);
                    const show = (e: React.MouseEvent) => {
                      e.stopPropagation();
                      e.preventDefault();
                      if (!checked) select([n.id]);
                      context({
                        left: Math.max(
                          0,
                          Math.min(innerWidth - 200, e.clientX),
                        ),
                        top: Math.max(
                          0,
                          Math.min(innerHeight - 390, e.clientY),
                        ),
                      });
                    };
                    return (
                      <motion.div
                        initial={{ opacity: 0, y: 4 }}
                        animate={{ opacity: 1, y: 0 }}
                        key={n.id}
                        className={"row " + (checked ? "chosen" : "")}
                        onContextMenu={show}
                      >
                        <input
                          type="checkbox"
                          aria-label={"Select " + n.name}
                          checked={checked}
                          onChange={() =>
                            select(
                              checked
                                ? selected.filter((x) => x !== n.id)
                                : [...selected, n.id],
                            )
                          }
                        />
                        <button onClick={() => choose(n)}>
                          {icon(n)}
                          <span>{n.name}</span>
                          {n.star && <Star fill="#f6bb52" stroke="none" />}
                        </button>
                        <small>{date(n.modified)}</small>
                        <small>{n.folder ? "—" : bytes(n.size)}</small>
                        <button aria-label={"Options " + n.name} onClick={show}>
                          <MoreHorizontal />
                        </button>
                      </motion.div>
                    );
                  })}
                </div>
              )}
            </>
          )}
          {tab > 2 &&
            (!extra ? (
              <div className="skeleton" />
            ) : tab === 3 ? (
              extra.length ? (
                extra.map((r: any) => (
                  <div className="event" key={r.sk}>
                    {r.action} · {r.name}
                    <small>{date(r.time)}</small>
                  </div>
                ))
              ) : (
                "No activity yet"
              )
            ) : (
              <div className="metrics">
                {Object.entries(extra)
                  .filter(([key]) => key !== "canSimulate")
                  .map(([k, v]) => (
                    <article key={k}>
                      <b>{k}</b>
                      <pre>
                        {typeof v === "object"
                          ? JSON.stringify(v, null, 2)
                          : String(v ?? "Unavailable")}
                      </pre>
                    </article>
                  ))}
                {extra.canSimulate && (
                  <Button onClick={() => dialog("Simulate regional outage")}>
                    Simulate regional failover
                  </Button>
                )}
              </div>
            ))}
        </section>
      </main>
      {menu && (
        <div className="menu" style={menu}>
          {Object.keys(actions).map((k) => (
            <button key={k} onClick={() => run(async () => actions[k]())}>
              {k}
            </button>
          ))}
        </div>
      )}
      {drag && (
        <div className="drop" onDragLeave={() => dragging(false)}>
          Drop to upload
        </div>
      )}
      {progress && (
        <div className="toast">
          {progress[0]} · {Math.round(progress[1])}%
          <progress max="100" value={progress[1]} />
        </div>
      )}
      <Dialog.Root
        open={!!modal}
        onOpenChange={(v) => {
          if (!v) close();
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="shade" />
          <Dialog.Content
            className={
              "dialog " +
              (dark ? "dark " : "") +
              (modal === "Preview" ? "wide" : "")
            }
            aria-describedby={undefined}
          >
            <Dialog.Title>{modal === "Preview" ? value : modal}</Dialog.Title>
            <Dialog.Close aria-label="Close">
              <X />
            </Dialog.Close>
            {modal === "Commands" ? (
              Object.entries(commands)
                .filter(([k]) => k.toLowerCase().includes(value.toLowerCase()))
                .map(([s, f]) => (
                  <button
                    className="option"
                    key={s}
                    onClick={() => {
                      close();
                      f();
                    }}
                  >
                    {s}
                  </button>
                ))
            ) : modal === "Preview" ? (
              extra.text !== undefined ? (
                <pre>{extra.text}</pre>
              ) : extra.mime.startsWith("image") ? (
                <img src={extra.url} alt={value} />
              ) : extra.mime.startsWith("video") ? (
                <video src={extra.url} controls />
              ) : (
                <iframe title={value} src={extra.url} />
              )
            ) : modal === "Versions" ? (
              extra.map((v: any) => (
                <button
                  key={v.version}
                  className="option"
                  onClick={() => run(() => patch({ version: v.version }))}
                >
                  {date(v.time)} · {bytes(v.size)}{" "}
                  {current?.version === v.version ? <Check /> : "Restore"}
                </button>
              ))
            ) : modal === "Copy link" ? (
              <input
                readOnly
                value={value}
                onFocus={(e) => e.target.select()}
              />
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const form = new FormData(e.currentTarget);
                  void run(async () => {
                    if (modal === "New folder") {
                      await api("folders", {
                        id: crypto.randomUUID(),
                        name: value,
                        parent,
                      });
                      close();
                      await refresh();
                    } else if (modal === "Share") {
                      const r = await api("nodes/" + current!.id + "/share", {
                        password: value,
                        hours: Number(form.get("hours")),
                      });
                      dialog("Copy link", location.origin + "/#" + r.token);
                    } else if (modal === "Simulate regional outage") {
                      await api("admin/simulate", {
                        confirm: value,
                      });
                      close();
                    } else
                      await patch(
                        modal === "Move"
                          ? { parent: value }
                          : modal === "Rename"
                            ? { name: value }
                            : { trash: true },
                      );
                  });
                }}
              >
                {modal === "Move" ? (
                  <select value={value} onChange={(e) => input(e.target.value)}>
                    <option value="">My files</option>
                    {nodes
                      .filter(
                        (n) =>
                          n.folder &&
                          visible(nodes, n.id) &&
                          !selected.includes(n.id),
                      )
                      .map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.name}
                        </option>
                      ))}
                  </select>
                ) : modal === "Simulate regional outage" ? (
                  <label>
                    Move staging traffic and writes to Singapore. Operator
                    failback required. Type SIMULATE to proceed.
                    <input
                      required
                      pattern="SIMULATE"
                      value={value}
                      onChange={(e) => input(e.target.value)}
                    />
                  </label>
                ) : modal === "Move to trash" ? (
                  <p>Restore these items within 30 days.</p>
                ) : (
                  <input
                    required
                    autoFocus
                    placeholder={
                      modal === "Share" ? "Password (8+ characters)" : "Name"
                    }
                    value={value}
                    onChange={(e) => input(e.target.value)}
                  />
                )}
                {modal === "Share" && (
                  <label>
                    Expires in hours
                    <input
                      type="number"
                      name="hours"
                      min="1"
                      max="720"
                      defaultValue={24}
                    />
                  </label>
                )}
                <Button>Confirm</Button>
              </form>
            )}
            {modal === "Commands" && (
              <input
                autoFocus
                placeholder="Filter commands"
                value={value}
                onChange={(e) => input(e.target.value)}
              />
            )}
            {error && <p role="alert">{error}</p>}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      {error && !modal && (
        <button
          role="alert"
          className="toast"
          onClick={() => {
            err("");
            void run(refresh);
          }}
        >
          {error} · Retry
        </button>
      )}
    </div>
  );
}
