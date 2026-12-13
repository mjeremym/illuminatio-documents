import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {cp, mkdir, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {mavenProjects} from '../../../illuminatio-parent/scripts/documentation/maven-source-roots.mjs';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const siteRoot = path.resolve(scriptDirectory, '..');
const documentsRoot = path.resolve(siteRoot, '..');
const developmentsRoot = path.dirname(documentsRoot);
const parentRoot = path.join(developmentsRoot, 'illuminatio-parent');
const generatedRoot = path.join(siteRoot, '.generated');
const generatedSourceRoot = path.join(siteRoot, 'src', 'generated');
const publishedRoot = path.join(siteRoot, 'static', 'javadoc');
const allowMissing = process.argv.includes('--allow-missing');

function runGit(repository, args, fallback = '') {
  try {
    return execFileSync('git', ['-C', repository, ...args], {encoding: 'utf8'}).trim();
  } catch {
    return fallback;
  }
}

async function filesUnder(root) {
  if (!existsSync(root)) return [];
  const files = [];
  for (const entry of await readdir(root, {withFileTypes: true})) {
    const candidate = path.join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...await filesUnder(candidate));
    } else if (entry.isFile()) {
      files.push(candidate);
    }
  }
  return files;
}

async function reactorModules() {
  const pom = await readFile(path.join(parentRoot, 'pom.xml'), 'utf8');
  return [...pom.matchAll(/<module>\.\.\/(illuminatio-[^<]+)<\/module>/g)]
    .map((match) => match[1]);
}

async function latestModified(files) {
  let latest = 0;
  for (const file of files) {
    const details = await stat(file);
    latest = Math.max(latest, details.mtimeMs);
  }
  return latest;
}

async function inspectProject(repository, project) {
  const name = project.name;
  if (!/^illuminatio-[a-z0-9-]+$/.test(name)) {
    throw new Error(`Unsafe reactor module name: ${name}`);
  }
  const sourceRoot = path.join(project.sourceRoot, 'java');
  const javaSources = (await filesUnder(sourceRoot)).filter((file) => file.endsWith('.java'));
  if (javaSources.length === 0) return null;

  const outputRoot = path.join(project.directory, 'target', 'reports', 'apidocs');
  const index = path.join(outputRoot, 'index.html');
  if (!existsSync(index)) {
    return {name, repository, state: 'missing', reason: 'Javadoc has not been generated'};
  }

  const freshnessInputs = [...javaSources, path.join(project.directory, 'pom.xml'), path.join(repository, 'pom.xml'), path.join(parentRoot, 'pom.xml')]
    .filter((file) => existsSync(file));
  const sourceModified = await latestModified(freshnessInputs);
  const outputModified = (await stat(index)).mtimeMs;
  if (outputModified < sourceModified) {
    return {name, repository, state: 'stale', reason: 'Javadoc predates Java or Maven source'};
  }

  return {
    name,
    repository,
    outputRoot,
    state: 'published',
    commit: runGit(repository, ['rev-parse', 'HEAD']),
    route: `/javadoc/${name}/`,
  };
}

async function main() {
  const projects = (await reactorModules()).flatMap((name) => {
    const repository = path.join(developmentsRoot, name);
    return mavenProjects(repository).map((project) => ({repository, project}));
  });
  const parentPom = await readFile(path.join(parentRoot, 'pom.xml'), 'utf8');
  for (const match of parentPom.matchAll(/<module>\s*([^<]+?)\s*<\/module>/g)) {
    if (match[1].startsWith('../')) continue;
    const directory = path.resolve(parentRoot, match[1]);
    if (!directory.startsWith(parentRoot + path.sep)) throw new Error('Application module escapes parent');
    projects.push(...mavenProjects(directory).map((project) => ({repository: parentRoot, project})));
  }
  const inspected = (await Promise.all(projects.map(({repository, project}) =>
    inspectProject(repository, project)))).filter(Boolean);
  const names = inspected.map((project) => project.name);
  if (new Set(names).size !== names.length) throw new Error('Duplicate Javadoc artifact identity');
  const unavailable = inspected.filter((module) => module.state !== 'published');

  if (unavailable.length > 0 && !allowMissing) {
    throw new Error(
      `Release Javadoc collection requires fresh output for every Java module:\n${unavailable
        .map((module) => `- ${module.name}: ${module.reason}`)
        .join('\n')}`,
    );
  }

  await rm(publishedRoot, {recursive: true, force: true});
  await mkdir(publishedRoot, {recursive: true});

  const candidates = inspected.filter((module) => module.state === 'published');
  const published = [];
  for (const module of candidates) {
    const destination = path.join(publishedRoot, module.name);
    try {
      await cp(module.outputRoot, destination, {recursive: true});
    } catch (error) {
      if (!allowMissing || error?.code !== 'ENOENT') throw error;
      await rm(destination, {recursive: true, force: true});
      unavailable.push({
        ...module,
        state: 'missing',
        reason: 'Javadoc disappeared while the local snapshot was being staged',
      });
      continue;
    }
    if (!existsSync(path.join(destination, 'index.html'))) {
      throw new Error(`Staged Javadoc is missing its index: ${module.name}`);
    }
    published.push(module);
  }

  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    allowMissing,
    expectedCount: inspected.length,
    publishedCount: published.length,
    modules: published.map(({name, commit, route}) => ({name, commit, route})),
    unavailable: unavailable.map(({name, state, reason}) => ({name, state, reason})),
  };

  const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
  await mkdir(generatedRoot, {recursive: true});
  await mkdir(generatedSourceRoot, {recursive: true});
  await writeFile(path.join(generatedRoot, 'javadoc-manifest.json'), serialized);
  await writeFile(path.join(generatedSourceRoot, 'javadoc-manifest.json'), serialized);

  console.log(`Staged Javadoc for ${published.length}/${inspected.length} Java modules.`);
  if (unavailable.length > 0) {
    console.warn(`Local snapshot omits unavailable Javadoc: ${unavailable.map((module) => module.name).join(', ')}`);
  }
}

await main();
