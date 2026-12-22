// Work on a separate thread so cold reads from a removable disk cannot stall chat.
import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";

function matches(directory, secondary, query) {
  const db = new DatabaseSync(path.join(directory, secondary ? "zlib3.db" : "swarmholler.db"),
    { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema = OFF");
    const table = secondary ? "terms" : "words";
    const source = secondary ? "NULL" : "source_id";
    const rows = db.prepare(
      "SELECT substr(title,1,320) title, substr(author,1,200) author, substr(year,1,20) year, " +
      "substr(lang,1,40) language, substr(format,1,24) format, " + source + " sourceId " +
      "FROM books WHERE rowid IN (SELECT rowid FROM " + table + " WHERE " + table + " MATCH ? LIMIT ?)"
    ).all(query.match, query.count);
    return rows.map(({ sourceId, ...book }) => {
      if (sourceId !== null && sourceId < 0) {
        return { ...book, source: "Project Gutenberg", url: "https://www.gutenberg.org/ebooks/" + (-sourceId) };
      }
      return { ...book, source: secondary ? "Z-Library 3" : "Z-Library 2" };
    });
  } finally {
    db.close();
  }
}

function searchBooks(catalog, query) {
  const primary = matches(catalog.directory, false, query);
  const secondary = catalog.secondary ? matches(catalog.directory, true, query) : [];
  const books = [];
  for (let i = 0; i < Math.max(primary.length, secondary.length); i++) {
    if (primary[i]) books.push(primary[i]);
    if (secondary[i]) books.push(secondary[i]);
  }
  return {
    scope: "Offline title and author metadata for Project Gutenberg and Z-Library " + (catalog.secondary ? "2 and 3" : "2"),
    books: books.slice(0, query.count),
  };
}

parentPort.postMessage(searchBooks(workerData.catalog, workerData.query));
