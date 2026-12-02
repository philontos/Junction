// Browser-owned attachments. Uploads only store files; terminal input is formed
// once, on explicit submission. Tasks and removed images cannot steal results.
export function createImageDrafts({ upload, change = () => {}, createURL = file => URL.createObjectURL(file), revokeURL = url => URL.revokeObjectURL(url) }) {
  const drafts = new Map();
  const items = id => drafts.get(id) || [];
  const present = (id, image) => items(id).includes(image);
  async function start(id, image) {
    image.controller = new AbortController(); image.state = "pending"; image.error = "";
    const timeout = setTimeout(() => image.controller.abort(), 60000);
    change(id);
    try {
      const text = await upload(id, image.file, image.controller.signal);
      if (!present(id, image)) return;
      image.text = text; image.state = "ready";
    } catch (error) {
      if (!present(id, image)) return;
      image.error = error.message; image.state = "failed";
    } finally { clearTimeout(timeout); }
    change(id);
  }
  function clear(id) {
    const old = items(id); drafts.delete(id);
    for (const image of old) { image.controller?.abort(); revokeURL(image.url); }
    change(id);
  }
  return {
    items,
    add(id, files) {
      const old = items(id), bytes = old.reduce((n, image) => n + image.file.size, 0);
      if (old.length + files.length > 8 || files.reduce((n, file) => n + file.size, bytes) > 25 * 1024 * 1024) return false;
      const added = files.map(file => ({ file, url: createURL(file), state: "pending", text: "", error: "" }));
      drafts.set(id, old.concat(added)); change(id);
      for (const image of added) void start(id, image);
      return true;
    },
    remove(id, image) {
      if (!present(id, image)) return;
      drafts.set(id, items(id).filter(other => other !== image));
      image.controller?.abort(); revokeURL(image.url); change(id);
    },
    retry(id, image) { if (present(id, image) && image.state === "failed") void start(id, image); },
    ready: id => items(id).every(image => image.state === "ready"),
    text: id => items(id).map(image => image.text).join("\n"),
    clear,
  };
}

export function clipboardImages(event) {
  const files = [...(event.clipboardData?.items || [])]
    .filter(item => item.kind === "file" && item.type.startsWith("image/"))
    .map(item => item.getAsFile()).filter(Boolean);
  if (files.length) { event.preventDefault(); event.stopPropagation(); }
  return files;
}
