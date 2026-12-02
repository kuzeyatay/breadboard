import { renderQuartz } from './quartz-read-client.ts';
import { existingGardenFolder, gardenContentRoot, gardenDirectory, GardenFilesystemError } from './garden-directory';
import { listGardenFolders } from './garden-filesystem';

const quartzPath = (value: string) => value.replace(/\s/g, '-').replace(/&/g, '-and-')
  .replace(/%/g, '-percent').replace(/[?#]/g, '');

/** Called only after the folder route has authorized this Garden. */
export async function readGardenFolderPage(clusterSlug: string, requested: string, signal?: AbortSignal) {
  const clusterDir = gardenDirectory(clusterSlug);
  const folders = listGardenFolders(clusterSlug);
  const folder = folders.find(entry => entry.folder === requested || quartzPath(entry.folder) === requested);
  if (!folder) throw new GardenFilesystemError('Folder not found', 404);
  existingGardenFolder(clusterDir, folder.folder);
  return renderQuartz("folder", { clusterDir, clusterSlug, contentRoot: gardenContentRoot(),
    folder: folder.folder, title: folder.name, folders }, signal);
}
