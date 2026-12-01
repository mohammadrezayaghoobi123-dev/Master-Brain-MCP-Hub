import fs from "node:fs";

const readJson = (path) => JSON.parse(fs.readFileSync(path, "utf8"));
const normalize = (value) => {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, normalize(value[key])]),
    );
  }
  return value;
};
const same = (left, right) =>
  JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));

const manifest = readJson("package.json");
const lock = readJson("package-lock.json");
const root = lock.packages?.[""];
if (!root) {
  throw new Error("package-lock.json is missing packages[\"\"]");
}

const errors = [];
for (const [name, version] of Object.entries(manifest.overrides ?? {})) {
  const resolved = Object.entries(lock.packages ?? {}).filter(
    ([path]) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`),
  );
  if (resolved.length === 0 || resolved.some(([, entry]) => entry.version !== version)) {
    errors.push(`override ${name}@${version} is not applied to every lockfile entry`);
  }
}
for (const key of [
  "name",
  "version",
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "engines",
]) {
  if (!same(manifest[key] ?? null, root[key] ?? null)) {
    errors.push(`packages[""].${key} differs from package.json`);
  }
}
for (const key of ["scripts", "devDependencies", "engines", "optionalDependencies"]) {
  if (Object.hasOwn(lock, key) && !same(manifest[key] ?? null, lock[key] ?? null)) {
    errors.push(`top-level package-lock ${key} differs from package.json`);
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(`FAIL: ${error}`);
  process.exitCode = 1;
} else {
  console.log("PASS: package.json and package-lock root metadata are consistent.");
}
