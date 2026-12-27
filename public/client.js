// Mirrors MAX_UPLOAD_BYTES in server.tsx. This is only the pre-flight check and the
// "max 25 MB" copy below — POST /i enforces the real limit.
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
// i.ding.bar URLs that a textarea holds before the server has their bytes. Leaving the page aborts those uploads.
const uploading = new Set();

(() => {
  const alpha = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const randId = () => {
    const a = new Uint8Array(8);
    crypto.getRandomValues(a);
    let s = "";
    for (const b of a) s += alpha[b % alpha.length];
    return s;
  };
  const EXT_BY_MIME = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/gif": "gif",
    "image/webp": "webp",
    "application/pdf": "pdf",
    "video/mp4": "mp4",
    "video/webm": "webm",
  };
  const extOf = (name, type) => {
    const e = (name.split(".").pop() || "").toLowerCase();
    if (["jpg", "jpeg", "png", "gif", "webp", "pdf", "mp4", "webm"].includes(e)) return e === "jpeg" ? "jpg" : e;
    return EXT_BY_MIME[type] || "";
  };
  // Code that changes a textarea fires "input" like typing does, so the image previews follow it.
  const setValue = (ta, v) => {
    ta.value = v;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const insertAt = (ta, s) => {
    const start = ta.selectionStart ?? ta.value.length, end = ta.selectionEnd ?? start;
    const pre = ta.value.slice(0, start), post = ta.value.slice(end);
    const sep = pre && !pre.endsWith("\n") ? "\n" : "";
    setValue(ta, pre + sep + s + post);
    const pos = (pre + sep + s).length;
    ta.setSelectionRange(pos, pos);
    ta.focus();
  };
  // An upload's URL points at bytes that are not on i.ding.bar yet, so its preview shows the local file.
  const localSrc = new Map();
  const pendings = new WeakMap();
  const setPending = (form, d) => {
    const btn = form && form.querySelector("button[type=submit]");
    if (!btn) return;
    if (!btn.dataset.label) btn.dataset.label = btn.textContent;
    const c = (pendings.get(form) || 0) + d;
    pendings.set(form, c);
    btn.disabled = c > 0;
    btn.textContent = c > 0 ? "uploading…" : btn.dataset.label;
  };
  const upload = async (ta, files) => {
    const form = ta.closest("form");
    for (const file of files) {
      const ext = extOf(file.name, file.type);
      if (!ext) {
        alert("unsupported file: " + file.name);
        continue;
      }
      if (file.size > MAX_UPLOAD_BYTES) {
        alert("too big (max 25 MB): " + file.name);
        continue;
      }
      const id = randId() + "." + ext;
      const url = "https://i.ding.bar/" + id;
      localSrc.set(url, URL.createObjectURL(file));
      insertAt(ta, url);
      uploading.add(url);
      setPending(form, 1);
      const fd = new FormData();
      fd.append("id", id);
      fd.append("file", file);
      try {
        const headers = { accept: "application/json" }; // errors come back as {error}, not as a page
        const r = await fetch("/i", {
          method: "POST",
          credentials: "same-origin",
          headers,
          body: fd,
          signal: AbortSignal.timeout(600_000),
        });
        if (!r.ok) {
          const text = await r.text();
          let msg;
          try {
            msg = JSON.parse(text).error;
          } catch {
            // A proxy's error page is not JSON.
          }
          setValue(ta, ta.value.replace(url, "").replace(/\n{3,}/g, "\n\n"));
          alert("upload failed (" + r.status + "): " + file.name + " — " + (msg || text.slice(0, 200)));
        }
      } catch (e) {
        setValue(ta, ta.value.replace(url, "").replace(/\n{3,}/g, "\n\n"));
        alert("upload error: " + file.name + " — " + e);
      } finally {
        uploading.delete(url);
        setPending(form, -1);
      }
    }
  };
  document.querySelectorAll("input[type=file][data-upload]").forEach((inp) => {
    const ta = inp.closest("form")?.querySelector("textarea[name=body]");
    if (!ta) return;
    inp.onchange = async () => {
      await upload(ta, inp.files);
      inp.value = "";
    };
  });
  const allTas = () => document.querySelectorAll("textarea[name=body]");
  if (!allTas().length) return;

  // Under each textarea: every image the post will show, with an × that takes its URL out.
  // BARE_URL and trimUrl copy bots.ts, and IMG_URL copies isImageUrl in server.tsx, so the preview shows exactly the
  // images the post shows. A test compares them.
  const BARE_URL =
    /https?:\/\/(?:[^\s<>\/?#\\@*'"`|&;,!—–…、，\p{Ps}\p{Pe}\p{Pi}\p{Pf}]+(?=[>*'"`|&;,!—–…、，\p{Ps}\p{Pe}\p{Pi}\p{Pf}][>*'"`|&;,!—–…、，\p{Ps}\p{Pe}\p{Pi}\p{Pf}\p{L}\p{M}\p{Nd}\-]*(?![^\s<\/?#\\]))|(?:[^\s<)\/?#\\]*@)?(?:(?![\](),;|*'—]https?:\/\/)(?:[^\s<()\/?#\\]|\((?:[^\s<()\/?#\\]|\([^\s<()\/?#\\]*\))*\)))+(?:[\/?#\\](?:(?![\](),;|*'—]https?:\/\/)(?:[^\s<>"()]|\((?:[^\s<>"()]|\([^\s<>"()]*\))*\)|\())*)?)/gu;
  const trimUrl = (url) => {
    const open = (o, c) => url.split(o).length - url.split(c).length;
    const spare = { ")": open("(", ")"), "]": open("[", "]") };
    let end = url.length;
    for (; ".,;:!?*'\"`>)]—–…“”‘’«»、，。".includes(url[end - 1]) && !(spare[url[end - 1]] >= 0); end--)
      if (url[end - 1] in spare) spare[url[end - 1]]++;
    return url.slice(0, end);
  };
  const IMG_URL = /\.(?:jpe?g|png|gif|webp|svg)(?:\?\S*)?$/i;
  const imagesIn = (text) => [...new Set((text.match(BARE_URL) || []).map(trimUrl).filter((u) => IMG_URL.test(u)))];
  const previewOf = (ta, u) => {
    const item = document.createElement("span");
    item.className = "body-image";
    item.dataset.url = u;
    const img = document.createElement("img");
    img.src = localSrc.get(u) || u;
    img.alt = "";
    const x = document.createElement("button");
    x.type = "button";
    x.textContent = "×";
    x.title = "take this image out of the post";
    x.onclick = () => setValue(ta, ta.value.split("\n" + u).join("").split(u).join(""));
    item.append(img, x);
    return item;
  };
  const render = (ta) => {
    let row = ta.nextElementSibling;
    if (!row?.classList.contains("body-images")) {
      row = document.createElement("div");
      row.className = "body-images";
      ta.after(row);
    }
    const urls = imagesIn(ta.value);
    // Keyed by URL: an image that stays in the post keeps its element and does not load again.
    const kept = new Map([...row.children].map((el) => [el.dataset.url, el]));
    row.replaceChildren(...urls.map((u) => kept.get(u) || previewOf(ta, u)));
    row.hidden = !urls.length;
    ta.form?.querySelectorAll(".share-image:not([aria-busy])").forEach((b) =>
      b.disabled = urls.includes(b.dataset.url) || urls.includes(b.dataset.mirror)
    );
  };
  document.addEventListener("input", (e) => {
    if (e.target.matches?.("textarea[name=body]")) render(e.target);
  });
  allTas().forEach(render);
  // ?submit= thumbnails: a click has the server copy the image to i.ding.bar and adds the copy's URL. When the
  // copy fails (an SVG, over 25 MB, a dead host), the post links the original. data-mirror keeps the copy, so a
  // click after × does not copy again. render() disables the button while either URL is in the post.
  document.querySelectorAll(".share-image").forEach((b) => {
    b.querySelector("img")?.addEventListener("error", () => b.remove());
    b.addEventListener("click", async () => {
      const ta = b.closest("form")?.querySelector("textarea[name=body]");
      if (!ta) return;
      if (!b.dataset.mirror) {
        b.disabled = true;
        b.setAttribute("aria-busy", "true");
        setPending(ta.form, 1);
        const fd = new FormData();
        fd.append("url", b.dataset.url);
        try {
          const r = await fetch("/i", {
            method: "POST",
            credentials: "same-origin",
            body: fd,
            signal: AbortSignal.timeout(60_000),
          });
          if (r.ok) b.dataset.mirror = (await r.text()).trim();
          else console.warn("could not copy " + b.dataset.url + " to i.ding.bar (HTTP " + r.status + "): linking it");
        } catch (e) {
          console.warn("could not copy " + b.dataset.url + " to i.ding.bar (" + e + "): linking it");
        } finally {
          b.removeAttribute("aria-busy");
          setPending(ta.form, -1);
        }
      }
      const u = b.dataset.mirror || b.dataset.url;
      setValue(ta, ta.value + (ta.value && !ta.value.endsWith("\n") ? "\n" : "") + u);
    });
  });
  let lastTa = null;
  document.addEventListener("focusin", (e) => {
    if (e.target.tagName === "TEXTAREA" && e.target.name === "body") lastTa = e.target;
  });
  const targetTa = () => lastTa || allTas()[0];
  const hasFiles = (e) => e.dataTransfer && [...(e.dataTransfer.types || [])].includes("Files");
  let depth = 0;
  document.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    depth++;
    document.body.classList.add("dropping");
  });
  document.addEventListener("dragleave", (e) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (!depth) document.body.classList.remove("dropping");
  });
  document.addEventListener("dragover", (e) => {
    if (hasFiles(e)) e.preventDefault();
  });
  document.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    document.body.classList.remove("dropping");
    const ta = targetTa();
    if (e.dataTransfer.files.length) upload(ta, e.dataTransfer.files);
  });

  const dlg = document.getElementById("draw-dialog");
  if (!dlg) return;
  const cv = dlg.querySelector("#draw-canvas");
  const ctx = cv.getContext("2d");
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  let tool = "pen", size = 4, drawing = false, last = null;
  const reset = () => {
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, cv.width, cv.height);
  };
  reset();
  const pos = (e) => {
    const r = cv.getBoundingClientRect();
    return { x: (e.clientX - r.left) * (cv.width / r.width), y: (e.clientY - r.top) * (cv.height / r.height) };
  };
  const paint = (a, b) => {
    ctx.strokeStyle = ctx.fillStyle = tool === "eraser" ? "#fff" : "#000";
    ctx.lineWidth = size;
    ctx.beginPath();
    if (a)
      ctx.moveTo(a.x, a.y), ctx.lineTo(b.x, b.y), ctx.stroke();
    else
      ctx.arc(b.x, b.y, size / 2, 0, Math.PI * 2), ctx.fill();
  };
  cv.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    cv.setPointerCapture(e.pointerId);
    drawing = true;
    last = pos(e);
    paint(null, last);
  });
  cv.addEventListener("pointermove", (e) => {
    if (!drawing) return;
    const p = pos(e);
    paint(last, p);
    last = p;
  });
  // It fires after pointerup and pointercancel, and when the browser takes the pointer away.
  cv.addEventListener("lostpointercapture", () => drawing = false);
  const setPressed = (group, sel) => {
    dlg.querySelectorAll("[" + group + "]").forEach((b) =>
      b.setAttribute("aria-pressed", b === sel ? "true" : "false")
    );
  };
  dlg.addEventListener("click", (e) => {
    const t = e.target;
    if (t === dlg) return dlg.close();
    if (!(t instanceof HTMLElement)) return;
    if (t.dataset.tool) tool = t.dataset.tool, setPressed("data-tool", t);
    else if (t.dataset.size) size = +t.dataset.size, setPressed("data-size", t);
    else if (t.hasAttribute("data-clear")) reset();
    else if (t.hasAttribute("data-cancel")) dlg.close();
    else if (t.hasAttribute("data-insert")) {
      const ta = targetTa();
      cv.toBlob((b) => {
        if (b) upload(ta, [new File([b], "drawing.png", { type: "image/png" })]);
        dlg.close();
      }, "image/png");
    }
  });
  document.querySelectorAll("[data-draw]").forEach((b) => {
    b.addEventListener("click", () => {
      const ta = b.closest("form")?.querySelector("textarea[name=body]");
      if (ta) lastTa = ta;
      reset();
      dlg.showModal();
    });
  });
})();

const fr = document.getElementById("search-form");
if (fr) {
  fr.onsubmit = (e) => {
    e.preventDefault();
    const v = fr.querySelector('input[name="search"]').value, p = new URLSearchParams();
    v.split(/\s+/).filter(Boolean).forEach((t) => {
      // The server's decodeLabels writes these filters into the box as key:value.
      const [, key, val] = /^(mention|replies_to|reactions|comments):(.+)$/.exec(t) ?? [];
      const k = { "#": "tag", "*": "org", "@": "usr", "~": "www" }[t[0]];
      if (key === "mention") p.append(key, val);
      else if (key) p.set(key, val);
      else if (k) {
        // A sigil alone names nothing, as in parseLabels (dht.ts).
        if (/[^#*@~]/.test(t.slice(1))) p.append(k, t.slice(1).toLowerCase());
      } else { p.set("q", (p.get("q") ? p.get("q") + " " : "") + t); }
    });
    globalThis.location.href = "/c?" + p;
  };
}

(() => {
  const ta = document.querySelector(".upload-form textarea[name=body]");
  if (!ta) return;
  // One draft per form: a private reply must not come back in another thread or in the public compose box.
  const KEY = "ding:compose-body:" + ta.form.getAttribute("action");
  const saved = sessionStorage.getItem(KEY);
  if (saved && !ta.value) {
    ta.value = saved;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  }
  sessionStorage.removeItem(KEY);
  let submitted = false;
  ta.form.addEventListener("submit", () => submitted = true);
  ta.addEventListener("input", () => submitted = false);
  globalThis.addEventListener("pagehide", () => {
    const draft = [...uploading].reduce(
      (s, url) => s.replace(url, "").replace(/\n{3,}/g, "\n\n").trimEnd(),
      ta.value,
    );
    // Back can show this same page again without a rerun, so an old draft is removed here too.
    if (!submitted && draft) sessionStorage.setItem(KEY, draft);
    else sessionStorage.removeItem(KEY);
  });
})();

// Logged-in only: <body data-unread> is absent for anonymous viewers.
(() => {
  if (document.body.dataset.unread === undefined || !("Notification" in globalThis)) return;
  if (Notification.permission === "default") {
    const b = document.createElement("button");
    b.textContent = "🔔 enable notifications";
    b.className = "notify-enable";
    b.onclick = async () => {
      await Notification.requestPermission();
      b.remove();
    };
    document.body.appendChild(b);
  }
  let last = +document.body.dataset.unread;
  const poll = async () => {
    const r = await fetch("/n/unread", { credentials: "same-origin", signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error("/n/unread answered HTTP " + r.status);
    const d = await r.json();
    if (d.count > last && Notification.permission === "granted") {
      (d.latest || []).slice(0, d.count - last).forEach((x) => {
        const nn = new Notification("ding", { body: x.title });
        nn.onclick = () => (globalThis.open(x.url, "_blank"), nn.close());
      });
    }
    last = d.count;
  };
  // Offline or mid-deploy, this tick fails and the next one recovers. Say so, rather than
  // leave an unhandled rejection in the console every minute.
  setInterval(() => poll().catch((e) => console.warn("unread poll failed:", e)), 60000);
})();
