import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { writeFile, rename, readFile, readdir } from "node:fs/promises";

const { metafile } = await build({
  metafile: true,
  absWorkingDir: fileURLToPath(new URL(".", import.meta.url)),
  entryPoints: ["ui/main.jsx"],
  outfile: "dist/app.js",
  bundle: true,
  minify: true,
  jsx: "automatic",
  target: "es2022",
  define: { "process.env.NODE_ENV": '"production"' },
  legalComments: "eof",
});
const packages = new Set();
for (const input of Object.keys(metafile.inputs)) {
  const match = input.match(/^(.+\/)?node_modules\/((?:@[^/]+\/)?[^/]+)\//);
  if (match) packages.add(match[0]);
}
const notices = [];
for (const path of [...packages].sort()) {
  const dir = new URL(path, import.meta.url);
  const { name, version } = JSON.parse(
    await readFile(new URL("package.json", dir), "utf8"),
  );
  const files = (await readdir(dir))
    .filter((file) => /^(licen[cs]e|notice)([-.].*)?$/i.test(file))
    .sort();
  if (!files.length) throw new Error("Missing license text for " + name);
  notices.push(name + "@" + version);
  for (const file of files)
    notices.push(await readFile(new URL(file, dir), "utf8"));
}
await writeFile(
  new URL("./dist/NOTICE.txt", import.meta.url),
  notices.join("\n\n"),
);
await rename(
  new URL("./dist/app.css", import.meta.url),
  new URL("./dist/style.css", import.meta.url),
);
await writeFile(
  new URL("./dist/theme.js", import.meta.url),
  await readFile(new URL("./ui/prepaint.js", import.meta.url)),
);
await writeFile(
  new URL("./dist/index.html", import.meta.url),
  `<!doctype html>
<html lang="ja"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="license" href="/NOTICE.txt"><title>Vega · Software Factory</title>
<script src="/theme.js"></script><link rel="stylesheet" href="/style.css"><script defer src="/app.js"></script>
</head><body><div id="root"></div></body></html>`,
);
