#!/usr/bin/env node

/**
 * Fetch module data from configured repositories
 *
 * This script clones nf-core module repositories locally and extracts
 * metadata from meta.yml files to populate the static site catalog.
 *
 * Usage: npm run fetch-modules
 */

import { writeFileSync, readFileSync, mkdirSync, existsSync, readdirSync, statSync } from 'fs';
import { dirname, join, basename, resolve } from 'path';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';
import { parse as parseYaml } from 'yaml';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '..');
const REPOS_DIR = join(PROJECT_ROOT, 'repos');
// REPOS_CONFIG overrides the config file, e.g. to preview a branch of a source repository
const CONFIG_PATH = process.env.REPOS_CONFIG ? resolve(process.env.REPOS_CONFIG) : join(PROJECT_ROOT, 'repos.config.json');
const OUTPUT_PATH = join(PROJECT_ROOT, 'src', 'data', 'modules.json');

/**
 * Load repository configuration
 */
function loadConfig() {
  if (!existsSync(CONFIG_PATH)) {
    throw new Error(`Configuration file not found: ${CONFIG_PATH}`);
  }
  const content = readFileSync(CONFIG_PATH, 'utf-8');
  return JSON.parse(content);
}

/**
 * Clone or update a repository using shallow clone.
 * An optional `branch` in the repository config checks out that branch
 * instead of the default one.
 */
function cloneOrUpdateRepo(repo) {
  const repoPath = join(REPOS_DIR, repo.name);
  const branchArg = repo.branch ? ` --branch "${repo.branch}"` : '';
  const clone = () => execSync(`git clone --depth 1${branchArg} "${repo.url}" "${repoPath}"`, { stdio: 'pipe' });

  if (existsSync(repoPath)) {
    console.log(`  Updating ${repo.name}${repo.branch ? ` (branch ${repo.branch})` : ''}...`);
    try {
      // Re-clone changed sources so the fetch refspec and remote HEAD are refreshed.
      const currentUrl = execSync('git config --get remote.origin.url', {
        cwd: repoPath,
        stdio: 'pipe',
      }).toString().trim();
      if (currentUrl !== repo.url) throw new Error('Repository URL changed');
      const fetch = repo.branch
        ? `git fetch --depth 1 origin "${repo.branch}" && git reset --hard FETCH_HEAD`
        : 'git fetch --depth 1 origin && git reset --hard origin/HEAD';
      execSync(fetch, { cwd: repoPath, stdio: 'pipe' });
    } catch (error) {
      console.warn(`  Warning: Failed to update ${repo.name}, re-cloning...`);
      execSync(`rm -rf "${repoPath}"`);
      clone();
    }
  } else {
    console.log(`  Cloning ${repo.name}${repo.branch ? ` (branch ${repo.branch})` : ''}...`);
    mkdirSync(REPOS_DIR, { recursive: true });
    clone();
  }

  // Detect default branch name (or use the configured branch)
  let defaultBranch = repo.branch || 'main';
  if (!repo.branch) {
    try {
      const ref = execSync('git symbolic-ref refs/remotes/origin/HEAD', {
        cwd: repoPath,
        stdio: 'pipe',
      }).toString().trim();
      defaultBranch = ref.replace('refs/remotes/origin/', '');
    } catch {
      // fallback to 'main'
    }
  }

  return { repoPath, defaultBranch };
}

/**
 * Slug used for anchors in the vocabulary's generated markdown
 * (same rule as slug() in bioimage-task-vocabulary/scripts/build.py).
 */
function vocabSlug(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * Load operations (with their categories and EDAM matches) from the
 * bioimage-task-vocabulary repository configured under `vocabulary`.
 * Returns null if no vocabulary is configured or it cannot be read; module
 * operations are then kept as declared, without labels or validation.
 */
function loadVocabulary(vocabConfig) {
  if (!vocabConfig || !vocabConfig.url) return null;
  const repo = { name: vocabConfig.name || '_vocabulary', url: vocabConfig.url, branch: vocabConfig.branch };
  console.log(`Loading operation vocabulary from ${vocabConfig.url}:`);
  try {
    const { repoPath, defaultBranch } = cloneOrUpdateRepo(repo);
    const dir = vocabConfig.path || 'vocabulary';
    const readYaml = (file) => parseYaml(readFileSync(join(repoPath, dir, file), 'utf-8'));
    const operationsDoc = readYaml('operations.yaml');
    const categoriesDoc = readYaml('categories.yaml');
    let terms = {};
    try {
      terms = Object.fromEntries((readYaml('terms.yaml').terms || []).map((t) => [t.id, t.label]));
    } catch {
      // labels for EDAM terms are optional
    }
    const commit = execSync('git rev-parse HEAD', { cwd: repoPath, stdio: 'pipe' }).toString().trim();
    const baseUrl = vocabConfig.url.replace(/\.git$/, '');
    const docsUrl = `${baseUrl}/blob/${commit}/${dir}/operations.md`;

    const edamTerm = (id) => {
      const local = id.replace(/^edam:/, '');
      return {
        id,
        label: terms[id] || local,
        url: `https://bioportal.bioontology.org/ontologies/EDAM-BIOIMAGING?p=classes&conceptid=${encodeURIComponent(`http://edamontology.org/${local}`)}`,
      };
    };

    const categoriesByOp = {};
    for (const cat of categoriesDoc.categories || []) {
      for (const opId of cat.operations || []) {
        (categoriesByOp[opId] ||= []).push({ id: cat.id, label: cat.label });
      }
    }

    const operations = (operationsDoc.operations || []).map((op, order) => {
      const signatures = op.signatures || [];
      const edamIds = [...new Set(signatures.map((s) => s.close_match).filter(Boolean))];
      return {
        id: op.id,
        label: op.label,
        order,
        url: `${docsUrl}#${vocabSlug(op.label)}`,
        categories: categoriesByOp[op.id] || [],
        examples: signatures.map((s) => s.example).filter(Boolean),
        edam: edamIds.map(edamTerm),
      };
    });

    console.log(`  ${operations.length} operations (${defaultBranch} @ ${commit.slice(0, 7)})\n`);
    return { source: baseUrl, commit, operations };
  } catch (error) {
    console.warn(`  Warning: could not load vocabulary (${error.message}); operations will not be validated\n`);
    return null;
  }
}

/**
 * Normalise the `operations` list of a meta.yml.
 * Entries are vocabulary ids ("op:detect"); a bare id ("detect"), a label
 * ("grow / shrink") or an object with an `id` are accepted too. Order is kept,
 * because it is the order in which the module performs the operations.
 */
function parseOperations(rawOps, vocab, context) {
  if (rawOps == null) return [];
  if (!Array.isArray(rawOps)) {
    console.warn(`  Warning: ${context}: 'operations' should be a list`);
    return [];
  }
  const byKey = new Map();
  for (const op of vocab?.operations || []) {
    byKey.set(op.id.toLowerCase(), op);
    byKey.set(op.id.replace(/^op:/, '').toLowerCase(), op);
    byKey.set(op.label.toLowerCase(), op);
  }
  const result = [];
  for (const entry of rawOps) {
    const raw = typeof entry === 'string' ? entry : entry?.id ?? entry?.operation;
    if (typeof raw !== 'string' || !raw.trim()) {
      console.warn(`  Warning: ${context}: ignoring operation entry ${JSON.stringify(entry)}`);
      continue;
    }
    const key = raw.trim().toLowerCase();
    const match = byKey.get(key) || byKey.get(key.replace(/^op:/, ''));
    if (match) {
      result.push({ id: match.id, label: match.label });
    } else {
      // ids must not contain spaces: they are matched as space-separated tokens in the UI
      const local = raw.trim().replace(/^op:/, '');
      const id = `op:${local.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '')}`;
      if (vocab) console.warn(`  Warning: ${context}: unknown operation '${raw}' (not in the vocabulary)`);
      result.push({ id, label: local, ...(vocab ? { unknown: true } : {}) });
    }
  }
  return result;
}

/**
 * Recursively find all meta.yml files in a directory
 */
function findMetaFiles(dir, files = []) {
  if (!existsSync(dir)) {
    return files;
  }

  const entries = readdirSync(dir);
  for (const entry of entries) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);

    if (stat.isDirectory()) {
      findMetaFiles(fullPath, files);
    } else if (entry === 'meta.yml' || entry === 'meta.yaml') {
      files.push(fullPath);
    }
  }

  return files;
}

/**
 * Parse a meta.yml file and extract module information
 */
function parseMetaFile(metaPath, repo, type, defaultBranch, vocab) {
  try {
    const content = readFileSync(metaPath, 'utf-8');
    const meta = parseYaml(content);

    if (!meta || !meta.name) {
      console.warn(`  Warning: Invalid meta.yml at ${metaPath}`);
      return null;
    }

    // Determine the module path relative to repo for GitHub URL
    const repoPath = join(REPOS_DIR, repo.name);
    const relativePath = metaPath.replace(repoPath + '/', '').replace('/meta.yml', '').replace('/meta.yaml', '');

    // Create URL-friendly slug
    const slug = `${repo.name}-${type}-${meta.name}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

    // Build GitHub URL to the module directory
    const repoBaseUrl = repo.url.replace(/\.git$/, '');
    const repository = `${repoBaseUrl}/tree/${defaultBranch}/${relativePath}`;

    // Process tools (may be array of objects with tool name as key)
    let tools = [];
    if (meta.tools && Array.isArray(meta.tools)) {
      tools = meta.tools.map((tool) => {
        if (typeof tool === 'string') {
          return { name: tool };
        }
        // Handle object format: { "tool_name": { description, homepage, ... } }
        const toolName = Object.keys(tool)[0];
        const toolInfo = tool[toolName] || {};
        return {
          name: toolName,
          description: toolInfo.description,
          homepage: toolInfo.homepage,
          documentation: toolInfo.documentation,
          licence: toolInfo.licence || toolInfo.license,
        };
      });
    }

    // Process inputs
    let inputs = [];
    if (meta.input && Array.isArray(meta.input)) {
      inputs = meta.input.map((input) => {
        if (typeof input === 'string') {
          return { name: input };
        }
        const inputName = Object.keys(input)[0];
        const inputInfo = input[inputName] || {};
        return {
          name: inputName,
          type: inputInfo.type,
          description: inputInfo.description,
          pattern: inputInfo.pattern,
        };
      });
    }

    // Process outputs
    let outputs = [];
    if (meta.output && Array.isArray(meta.output)) {
      outputs = meta.output.map((output) => {
        if (typeof output === 'string') {
          return { name: output };
        }
        const outputName = Object.keys(output)[0];
        const outputInfo = output[outputName] || {};
        return {
          name: outputName,
          type: outputInfo.type,
          description: outputInfo.description,
          pattern: outputInfo.pattern,
        };
      });
    }

    // Process authors/maintainers (remove @ prefix)
    const authors = (meta.authors || []).map((a) => (typeof a === 'string' ? a.replace(/^@/, '') : a));
    const maintainers = (meta.maintainers || []).map((m) => (typeof m === 'string' ? m.replace(/^@/, '') : m));

    // Operations from the bioimage task vocabulary (optional, ordered)
    const operations = parseOperations(meta.operations, vocab, `${repo.name}/${relativePath}`);

    return {
      name: meta.name,
      slug,
      description: meta.description || 'No description available',
      type,
      source: repo.name,
      sourceLabel: repo.label,
      repository,
      keywords: meta.keywords || [],
      operations: operations.length > 0 ? operations : undefined,
      tools: tools.length > 0 ? tools : undefined,
      components: meta.components || undefined,
      authors,
      maintainers: maintainers.length > 0 ? maintainers : undefined,
      inputs: inputs.length > 0 ? inputs : undefined,
      outputs: outputs.length > 0 ? outputs : undefined,
    };
  } catch (error) {
    console.warn(`  Warning: Failed to parse ${metaPath}: ${error.message}`);
    return null;
  }
}

/**
 * Check if a module matches the keyword filter configured for a repository.
 * If no keywordFilter is configured, all modules pass.
 */
function matchesKeywordFilter(module, repo) {
  if (!repo.keywordFilter || !Array.isArray(repo.keywordFilter)) {
    return true;
  }
  const keywords = (module.keywords || []).map(k => k.toLowerCase());
  return repo.keywordFilter.some(filter => keywords.includes(filter.toLowerCase()));
}

/**
 * Process a repository and extract all modules/subworkflows
 */
function processRepository(repo, defaultBranch, vocab) {
  const repoPath = join(REPOS_DIR, repo.name);
  const modules = [];

  // Find modules
  const modulesDir = join(repoPath, 'modules');
  const moduleMetaFiles = findMetaFiles(modulesDir);
  console.log(`  Found ${moduleMetaFiles.length} modules`);

  for (const metaPath of moduleMetaFiles) {
    const module = parseMetaFile(metaPath, repo, 'module', defaultBranch, vocab);
    if (module && matchesKeywordFilter(module, repo)) {
      modules.push(module);
    }
  }

  // Find subworkflows
  const subworkflowsDir = join(repoPath, 'subworkflows');
  const subworkflowMetaFiles = findMetaFiles(subworkflowsDir);
  console.log(`  Found ${subworkflowMetaFiles.length} subworkflows`);

  for (const metaPath of subworkflowMetaFiles) {
    const subworkflow = parseMetaFile(metaPath, repo, 'subworkflow', defaultBranch, vocab);
    if (subworkflow && matchesKeywordFilter(subworkflow, repo)) {
      modules.push(subworkflow);
    }
  }

  return modules;
}

/**
 * Main function
 */
async function main() {
  console.log('Fetching module data from repositories...\n');

  // Load configuration
  const config = loadConfig();
  console.log(`Found ${config.repositories.length} repositories in configuration\n`);

  // Load the operation vocabulary (optional)
  const vocab = loadVocabulary(config.vocabulary);

  // Process each repository
  const allModules = [];

  for (const repo of config.repositories) {
    console.log(`Processing ${repo.label} (${repo.name}):`);

    try {
      const { defaultBranch } = cloneOrUpdateRepo(repo);
      const modules = processRepository(repo, defaultBranch, vocab);
      allModules.push(...modules);
      console.log(`  Total: ${modules.length} items\n`);
    } catch (error) {
      console.error(`  Error processing ${repo.name}: ${error.message}\n`);
    }
  }

  // Sort modules by name
  allModules.sort((a, b) => a.name.localeCompare(b.name));

  // Ensure output directory exists
  mkdirSync(dirname(OUTPUT_PATH), { recursive: true });

  // Operation index: vocabulary operations (in vocabulary order) plus any
  // unknown ids found in meta.yml files, each with the number of modules using it
  const opCounts = {};
  for (const m of allModules) {
    for (const id of new Set((m.operations || []).map((op) => op.id))) opCounts[id] = (opCounts[id] || 0) + 1;
  }
  const operations = (vocab?.operations || []).map((op) => ({ ...op, moduleCount: opCounts[op.id] || 0 }));
  const unknownOps = new Map();
  for (const m of allModules) {
    for (const op of m.operations || []) {
      if (!operations.some((o) => o.id === op.id) && !unknownOps.has(op.id)) {
        unknownOps.set(op.id, { id: op.id, label: op.label, ...(vocab ? { unknown: true } : {}), categories: [], examples: [], edam: [], moduleCount: opCounts[op.id] });
      }
    }
  }
  operations.push(...unknownOps.values());

  // Write modules to JSON file
  writeFileSync(
    OUTPUT_PATH,
    JSON.stringify(
      {
        lastUpdated: new Date().toISOString(),
        vocabulary: vocab ? { source: vocab.source, commit: vocab.commit } : null,
        operations,
        modules: allModules,
      },
      null,
      2
    )
  );

  console.log(`\nWrote ${allModules.length} modules to ${OUTPUT_PATH}`);

  // Summary by source
  const bySources = {};
  for (const m of allModules) {
    bySources[m.sourceLabel] = (bySources[m.sourceLabel] || 0) + 1;
  }
  console.log('\nSummary by source:');
  for (const [source, count] of Object.entries(bySources)) {
    console.log(`  ${source}: ${count}`);
  }

  // Summary by type
  const byType = {};
  for (const m of allModules) {
    byType[m.type] = (byType[m.type] || 0) + 1;
  }
  console.log('\nSummary by type:');
  for (const [type, count] of Object.entries(byType)) {
    console.log(`  ${type}: ${count}`);
  }

  // Summary by operation
  const annotated = allModules.filter((m) => m.operations?.length).length;
  console.log(`\nModules with operations: ${annotated}`);
  for (const op of operations.filter((o) => o.moduleCount > 0)) {
    console.log(`  ${op.label}${op.unknown ? ' (unknown)' : ''}: ${op.moduleCount}`);
  }
}

main().catch((error) => {
  console.error('Error:', error);
  process.exit(1);
});
