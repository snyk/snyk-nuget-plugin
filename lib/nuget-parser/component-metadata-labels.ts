import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import debugModule from 'debug';
import { FREQ_SYSTEM_DEPENDENCIES } from './parsers/dotnet-core-parser';

const debug = debugModule('snyk');

// Labels in the shape sbom-export reads, added only for --include-component-metadata.
export const HASH_SHA512_LABEL = 'hash:sha-512';
export const DISTRIBUTION_URL_LABEL = 'distribution:url';

export type ComponentMetadataLabels = Record<string, string>;

const NUGET_ORG_SERVICE_INDEX = 'https://api.nuget.org/v3/index.json';
const NUGET_ORG_FLAT_CONTAINER = 'https://api.nuget.org/v3-flatcontainer';
const SHA512_BYTES = 64;

// Companion files are tiny; the caps stop a hostile repository pointing them at
// something huge. A .nupkg is hashed in chunks rather than read whole.
const MAX_SHA512_FILE_BYTES = 1024;
const MAX_METADATA_FILE_BYTES = 1024 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;

// MyGet's pre-authenticated feeds carry the API key in the path:
// /F/<feed>/auth/<key>/api/v3/index.json. Only that shape matches.
function hasAuthSegment(pathname: string): boolean {
  const segments = pathname.split('/').map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });
  for (let i = 2; i + 1 < segments.length; i++) {
    if (
      segments[i].toLowerCase() === 'auth' &&
      segments[i - 2].toLowerCase() === 'f' &&
      segments[i + 1] !== ''
    ) {
      return true;
    }
  }
  return false;
}

// Reduce an absolute http(s) URL to its identity: drop credentials, query and
// fragment. A MyGet pre-authenticated feed URL is rejected outright.
export function sanitizeUrl(rawUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return undefined;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.host) {
    return undefined;
  }
  if (hasAuthSegment(url.pathname)) {
    return undefined;
  }
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return url.toString();
}

// NuGet's .nupkg.sha512 holds the base64 SHA-512 of the .nupkg, but sbom-export
// drops non-hex digests. Decoding is strict: Buffer.from silently skips invalid
// characters, so the input must round-trip and decode to exactly 64 bytes.
export function base64Sha512ToHex(b64: string): string | undefined {
  const trimmed = b64.trim();
  const raw = Buffer.from(trimmed, 'base64');
  if (raw.length !== SHA512_BYTES || raw.toString('base64') !== trimmed) {
    return undefined;
  }
  return raw.toString('hex');
}

// Reads a regular file, or returns undefined, so a device or FIFO is never opened.
function readRegularFile(
  filePath: string,
  maxBytes?: number,
): Buffer | undefined {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      debug(`Ignoring ${filePath}: not a regular file`);
      return undefined;
    }
    if (maxBytes !== undefined && stat.size > maxBytes) {
      debug(`Ignoring ${filePath}: larger than ${maxBytes} bytes`);
      return undefined;
    }
    return fs.readFileSync(filePath);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      debug(`Could not read ${filePath}: ${error}`);
    }
    return undefined;
  }
}

export function sha512FileHex(filePath: string): string | undefined {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      debug(`Ignoring ${filePath}: not a regular file`);
      return undefined;
    }
    fd = fs.openSync(filePath, 'r');
    const hash = crypto.createHash('sha512');
    const chunk = Buffer.alloc(HASH_CHUNK_BYTES);
    let bytesRead: number;
    while ((bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(chunk.subarray(0, bytesRead));
    }
    return hash.digest('hex');
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      debug(`Could not read ${filePath}: ${error}`);
    }
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (error: unknown) {
        debug(`Could not close ${filePath}: ${error}`);
      }
    }
  }
}

function readSha512File(filePath: string): string | undefined {
  const data = readRegularFile(filePath, MAX_SHA512_FILE_BYTES);
  if (data === undefined) {
    return undefined;
  }
  const hex = base64Sha512ToHex(data.toString('utf-8'));
  if (hex === undefined) {
    debug(`Ignoring malformed ${filePath}`);
  }
  return hex;
}

// The feed a package was restored from, as NuGet records it in .nupkg.metadata.
function readMetadataSource(packageDir: string): string | undefined {
  const data = readRegularFile(
    path.join(packageDir, '.nupkg.metadata'),
    MAX_METADATA_FILE_BYTES,
  );
  if (data === undefined) {
    return undefined;
  }
  try {
    const source = JSON.parse(data.toString('utf-8'))?.source;
    return typeof source === 'string' ? source : undefined;
  } catch {
    debug(`Ignoring malformed .nupkg.metadata in ${packageDir}`);
    return undefined;
  }
}

// For nuget.org we can build the .nupkg's own URL. Any other http(s) feed gets
// its sanitised service index URL: resolving its PackageBaseAddress would need a
// network call, which this plugin does not make. Local feeds get no URL.
export function distributionUrl(
  source: string | undefined,
  id: string,
  version: string,
): string | undefined {
  if (!source) {
    return undefined;
  }
  const clean = sanitizeUrl(source);
  if (!clean) {
    return undefined;
  }
  if (clean.toLowerCase() === NUGET_ORG_SERVICE_INDEX) {
    const lowerId = encodeURIComponent(id.toLowerCase());
    const lowerVersion = encodeURIComponent(version.toLowerCase());
    return `${NUGET_ORG_FLAT_CONTAINER}/${lowerId}/${lowerVersion}/${lowerId}.${lowerVersion}.nupkg`;
  }
  return clean;
}

function buildLabels(
  hash: string | undefined,
  url: string | undefined,
): ComponentMetadataLabels {
  const labels: ComponentMetadataLabels = {};
  if (hash) {
    labels[HASH_SHA512_LABEL] = hash;
  }
  if (url) {
    labels[DISTRIBUTION_URL_LABEL] = url;
  }
  return labels;
}

// PackageReference: packages live at <folder>/<id>/<version>/ (both lowercase)
// in one of the assets file's packageFolders. The first folder with a valid
// .nupkg.sha512 wins; failing that, the first folder with the .nupkg is hashed.
// libraries[*].sha512 is NuGet's content hash, not the file's, so it is not used.
export function packageReferenceLabels(
  id: string,
  version: string,
  packageFolders: string[],
): ComponentMetadataLabels {
  const lowerId = id.toLowerCase();
  const lowerVersion = version.toLowerCase();
  const nupkgName = `${lowerId}.${lowerVersion}.nupkg`;
  const packageDirs = packageFolders.map((folder) =>
    path.join(folder, lowerId, lowerVersion),
  );

  let hash: string | undefined;
  let hashDir: string | undefined;
  for (const dir of packageDirs) {
    hash = readSha512File(path.join(dir, `${nupkgName}.sha512`));
    if (hash) {
      hashDir = dir;
      break;
    }
  }
  if (!hash) {
    for (const dir of packageDirs) {
      hash = sha512FileHex(path.join(dir, nupkgName));
      if (hash) {
        hashDir = dir;
        break;
      }
    }
  }

  // The URL must describe the file the hash describes, so read the metadata
  // beside it; with no hash, use the first folder that has metadata.
  let source: string | undefined;
  if (hashDir) {
    source = readMetadataSource(hashDir);
  } else {
    for (const dir of packageDirs) {
      source = readMetadataSource(dir);
      if (source) {
        break;
      }
    }
  }

  return buildLabels(hash, distributionUrl(source, id, version));
}

// packages.config: packages live at <packagesFolder>/<id>.<version>/, and the
// .nupkg is hashed. NuGet writes no .nupkg.metadata there, so there is no URL.
export function packagesConfigLabels(
  id: string,
  version: string,
  packagesFolder: string,
): ComponentMetadataLabels {
  const nupkg = path.resolve(
    packagesFolder,
    `${id}.${version}`,
    `${id}.${version}.nupkg`,
  );
  return buildLabels(sha512FileHex(nupkg), undefined);
}

// The assets file's packageFolders, absolute paths only: a relative key would
// resolve against the working directory, letting a repository point the
// plugin at arbitrary files of its own.
export function packageFoldersFromAssets(manifest: any): string[] {
  const folders = manifest?.packageFolders;
  if (!folders || typeof folders !== 'object') {
    return [];
  }
  return Object.keys(folders).filter((folder) => {
    if (!path.isAbsolute(folder)) {
      debug(`Ignoring relative package folder ${folder}`);
      return false;
    }
    return true;
  });
}

// The lowercase `id/version` keys of the assets file's package libraries, so a
// project reference sharing a package's id and version doesn't get its hash.
export function packageLibrariesFromAssets(manifest: any): Set<string> {
  const keys = new Set<string>();
  for (const [key, library] of Object.entries<any>(manifest?.libraries || {})) {
    if (library?.type === 'package') {
      keys.add(key.toLowerCase());
    }
  }
  return keys;
}

// Attach labels to every package node of a dep tree, leaving out the root and
// the synthetic freqSystemDependencies node. Nodes without metadata are left
// untouched, so the tree only changes where there is something to report.
export function labelDepTree(
  tree: any,
  labelsFor: (id: string, version: string) => ComponentMetadataLabels,
): void {
  const cache = new Map<string, ComponentMetadataLabels>();
  // Nodes are shared across edges and cycles, so each is walked once.
  const visited = new Set<object>();
  const visit = (node: any) => {
    for (const child of Object.values<any>(node?.dependencies || {})) {
      if (!child || visited.has(child)) {
        continue;
      }
      visited.add(child);
      if (child.name !== FREQ_SYSTEM_DEPENDENCIES && child.version) {
        const key = `${child.name}@${child.version}`;
        let labels = cache.get(key);
        if (labels === undefined) {
          labels = labelsFor(child.name, child.version);
          cache.set(key, labels);
        }
        if (Object.keys(labels).length > 0) {
          child.labels = { ...(child.labels || {}), ...labels };
        }
      }
      visit(child);
    }
  };
  visit(tree);
}
