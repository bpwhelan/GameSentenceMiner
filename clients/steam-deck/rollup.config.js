import deckyPlugin from "@decky/rollup";
import { rollup } from "rollup";
import { readFile } from "node:fs/promises";

export default deckyPlugin({plugins: [{
  name: "gsm-reader-document",
  resolveId(id) { if (id === "gsm-reader-document") return "\0gsm-reader-document"; },
  async load(id) {
    if (id !== "\0gsm-reader-document") return null;
    const reader = await rollup({input: "reader/reader.js"});
    try {
      for (const file of reader.watchFiles) this.addWatchFile(file);
      for (const file of ["reader/index.html", "reader/reader.css"]) this.addWatchFile(file);
      const {output: [script]} = await reader.generate({format: "iife"});
      const css = await readFile("reader/reader.css", "utf8");
      const html = (await readFile("reader/index.html", "utf8"))
        .replace("/* READER_STYLE */", () => css)
        .replace("/* READER_SCRIPT */", () => script.code.replace(/<\/script/gi, "<\\/script"));
      return "export default " + JSON.stringify(html);
    } finally { await reader.close(); }
  }
}]});
