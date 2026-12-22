//! Build bounded direction hints for the dashboard's *read-only* search
//! worker. No user text or query travels through this process. The worker
//! compares original vectors and retains control of ranking and permissions.
//! An unsupported database or interrupted pipe simply discards this batch.
use rusqlite::{params_from_iter, types::ValueRef, Connection, OpenFlags};
use serde::Deserialize;
use std::collections::HashMap;
use std::io::{BufWriter, Read, Write};
use std::path::Path;

const MAX_REQUEST: u64 = 96 * 1024;
const MAX_ROWS: usize = 200_000;
const MAX_BATCH: usize = 96 * 1024 * 1024;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    version: String,
    schema: i64,
    gardens: Vec<String>,
    model: String,
    dimension: usize,
}

// Round each direction, retaining the actual norm of its rounding error.
// The query worker uses that bound to discard only impossible matches.
// Scores for the final results always come from the original float data.
fn quantize(blob: &[u8], packed: &mut [u8]) -> Option<(f64, f64)> {
    let floats = || {
        blob.chunks_exact(4)
            .map(|p| f64::from(f32::from_le_bytes([p[0], p[1], p[2], p[3]])))
    };
    let (mut sum, mut max) = (0_f64, 0_f64);
    for value in floats() {
        sum += value * value;
        max = max.max(value.abs());
    }
    // A non-finite vector or a zero vector can never get a positive cosine.
    if !sum.is_finite() || max == 0.0 {
        return None;
    }
    let step = max / 127.0;
    let factor = 127.0 / max;
    let mut error = 0.0;
    for (value, dst) in floats().zip(packed) {
        let rounded = (value * factor + 127.5) as i32 - 127;
        *dst = rounded as u8;
        let delta = value - f64::from(rounded) * step;
        error += delta * delta;
    }
    let magnitude = sum.sqrt();
    Some((step / magnitude, error.sqrt() / magnitude + 1e-9))
}

fn read_request(input: impl Read) -> Result<Request> {
    let mut data = Vec::new();
    input.take(MAX_REQUEST + 1).read_to_end(&mut data)?;
    if data.len() as u64 > MAX_REQUEST {
        return Err("oversized request".into());
    }
    let request: Request = serde_json::from_slice(&data)?;
    if !(1..=4096).contains(&request.dimension)
        || !(1..=256).contains(&request.gardens.len())
        || !request.gardens.iter().all(|s| (1..=512).contains(&s.len()))
        || !(1..=1024).contains(&request.model.len())
        || !(1..=128).contains(&request.version.len())
    {
        return Err("unsupported request".into());
    }
    Ok(request)
}

// Both indexes already cover rowid. Joining them here avoids reading the
// much larger table of passages. Keep every occurrence of a shared embedding.
type Members = HashMap<Vec<u8>, Vec<(i64, u32)>>;
fn scoped_rows(conn: &Connection, request: &Request) -> Result<Members> {
    let positions: HashMap<_, _> = request
        .gardens
        .iter()
        .enumerate()
        .map(|(i, g)| (g.as_str(), i as u32))
        .collect();
    if positions.len() != request.gardens.len() {
        return Err("duplicate scope".into());
    }
    let marks = vec!["?"; positions.len()].join(",");
    let mut statement = conn.prepare(&format!(
        "SELECT rowid, garden_slug FROM semantic_chunks INDEXED BY idx_semantic_chunks_garden_page
         WHERE garden_slug IN ({marks})"
    ))?;
    let mut rows = statement.query(params_from_iter(request.gardens.iter()))?;
    let mut scope = HashMap::new();
    while let Some(row) = rows.next()? {
        let id = row.get::<_, i64>(0)?;
        let slug = row.get_ref(1)?.as_str()?;
        if id.unsigned_abs() > 9_007_199_254_740_991
            || scope.len() >= MAX_ROWS
            || (scope.len() + 1) * (request.dimension + 96) > MAX_BATCH
        {
            return Err("scope too large".into());
        }
        scope.insert(id, *positions.get(slug).ok_or("unexpected scope")?);
    }
    let mut members = Members::with_capacity(scope.len());
    let mut statement = conn.prepare(
        "SELECT rowid, content_hash FROM semantic_chunks INDEXED BY idx_semantic_chunks_content_hash"
    )?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let id = row.get::<_, i64>(0)?;
        if let Some(position) = scope.remove(&id) {
            let hash = row.get_ref(1)?.as_str()?.as_bytes();
            if hash.len() > 256 {
                return Err("invalid content key".into());
            }
            members
                .entry(hash.to_vec())
                .or_default()
                .push((id, position));
        }
    }
    if !scope.is_empty() {
        return Err("incomplete scope".into());
    }
    Ok(members)
}

fn stream(root: &Path, input: impl Read, output: impl Write) -> Result<()> {
    let request = read_request(input)?;
    let file = root.join("database").join("brain.db");
    let mut connection = Connection::open_with_flags(
        file,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    connection.busy_timeout(std::time::Duration::from_millis(100))?;
    connection.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;")?;
    let conn = connection.transaction()?;
    // The parent has its own open read transaction. Never attach a rowid
    // from a different index revision, schema or generation to its snapshot.
    let version: String = conn.query_row(
        "SELECT generation || ':' || revision FROM semantic_vector_revision WHERE singleton=1",
        [],
        |r| r.get(0),
    )?;
    let schema: i64 = conn.query_row("PRAGMA schema_version", [], |r| r.get(0))?;
    if version != request.version || schema != request.schema {
        return Err("snapshot changed".into());
    }

    let members = scoped_rows(&conn, &request)?;
    let mut statement = conn.prepare(
        "SELECT content_hash, vector_blob FROM semantic_embedding_cache NOT INDEXED WHERE model=?",
    )?;
    let mut rows = statement.query([&request.model])?;
    // BBV1 is little endian. Each record contains an exactly representable
    // rowid, Garden position, scale and error, then dimension signed bytes.
    // The reader publishes nothing until it validates the trailer and exit.
    let mut writer = BufWriter::with_capacity(256 * 1024, output);
    writer.write_all(b"BBV1")?;
    writer.write_all(&(request.dimension as u32).to_le_bytes())?;
    let mut record = vec![0_u8; 28 + request.dimension];
    let mut count = 0_u32;
    while let Some(row) = rows.next()? {
        let Some(references) = members.get(row.get_ref(0)?.as_str()?.as_bytes()) else {
            continue;
        };
        let ValueRef::Blob(blob) = row.get_ref(1)? else {
            // The JS path supports legacy JSON and uses the original parser.
            return Err("legacy vector".into());
        };
        if blob.len() < 4 {
            return Err("legacy vector".into());
        }
        if blob.len() / 4 != request.dimension {
            continue;
        }
        let Some((scale, error)) = quantize(blob, &mut record[28..]) else {
            continue;
        };
        record[12..20].copy_from_slice(&scale.to_le_bytes());
        record[20..28].copy_from_slice(&error.to_le_bytes());
        for &(id, position) in references {
            record[0..8].copy_from_slice(&(id as f64).to_le_bytes());
            record[8..12].copy_from_slice(&position.to_le_bytes());
            writer.write_all(&record)?;
            count += 1;
        }
    }
    writer.write_all(b"END1")?;
    writer.write_all(&count.to_le_bytes())?;
    writer.flush()?;
    Ok(())
}

/// Private stdin/stdout protocol used only from the isolated dashboard reader.
pub fn write_garden_vectors() -> bool {
    let Some(root) = std::env::var_os("BREADBOARD_DATA_DIR") else {
        return false;
    };
    let path = Path::new(&root);
    path.is_absolute() && stream(path, std::io::stdin().lock(), std::io::stdout().lock()).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;
    use serde_json::json;

    fn bytes(vector: &[f32]) -> Vec<u8> {
        vector.iter().flat_map(|x| x.to_le_bytes()).collect()
    }

    #[test]
    fn quantization_bounds_include_exact_scores_even_at_extreme_scales() {
        let mut state = 0xc07e_c501u32;
        let mut random = || {
            state = state.wrapping_mul(1664525).wrapping_add(1013904223);
            f64::from(state) / 2147483648.0 - 1.0
        };
        for d in [1, 2, 3, 17, 127, 384, 1024, 4096] {
            for n in 0..512 {
                let scale = [1e-45, 1e-35, 1.0, 1e25, 1e38][n % 5];
                let mut v: Vec<_> = (0..d).map(|_| (scale * random()) as f32).collect();
                v[0] = scale as f32;
                let query: Vec<_> = v
                    .iter()
                    .map(|&x| match n % 4 {
                        0 => f64::from(x),
                        1 => -f64::from(x),
                        2 => f64::from(x) + scale * 1e-7 * random(),
                        _ => random(),
                    })
                    .collect();
                let mut packed = vec![0; d];
                let (factor, bound) = quantize(&bytes(&v), &mut packed).unwrap();
                let mag = v.iter().map(|&x| f64::from(x).powi(2)).sum::<f64>().sqrt();
                let q = query.iter().map(|x| x * x).sum::<f64>().sqrt();
                let exact = v
                    .iter()
                    .zip(&query)
                    .map(|(&x, y)| f64::from(x) * y)
                    .sum::<f64>()
                    / (mag * q);
                let approx = packed
                    .iter()
                    .zip(&query)
                    .map(|(&x, y)| f64::from(x as i8) * y / q)
                    .sum::<f64>()
                    * factor;
                assert!((exact - approx).abs() <= bound, "d={d} trial={n}");
                assert!(bound <= 1.0 && factor > 0.0 && factor <= 1.0);
            }
        }
        for v in [
            [0., 0.],
            [1., f32::NAN],
            [f32::INFINITY, 1.],
            [0., f32::NEG_INFINITY],
        ] {
            assert_eq!(quantize(&bytes(&v), &mut [0; 2]), None);
        }
    }

    #[test]
    fn reject_invalid_or_unbounded_requests() {
        let req =
            json!({"version":"s:7","schema":6,"gardens":["b","a"],"model":"test","dimension":2});
        assert!(read_request(req.to_string().as_bytes()).is_ok());
        for (field, value) in [
            ("path", json!("some-file")),
            ("schema", json!(false)),
            ("version", json!("")),
            ("model", json!("a".repeat(1025))),
            ("dimension", json!(-1)),
            ("dimension", json!(0)),
            ("dimension", json!(4097)),
            ("gardens", json!([])),
            ("gardens", json!([""])),
            ("gardens", json!(vec!["a"; 257])),
            ("gardens", json!(["a".repeat(513)])),
        ] {
            let mut bad = req.clone();
            bad[field] = value;
            assert!(read_request(bad.to_string().as_bytes()).is_err());
        }
        let mut big = req.to_string();
        big.push_str(&" ".repeat(MAX_REQUEST as usize));
        assert!(read_request(big.as_bytes()).is_err());
    }

    #[test]
    fn snapshot_scope_shared_vectors_and_binary_format() {
        let temp = tempfile::tempdir().unwrap();
        let dbdir = temp.path().join("database");
        std::fs::create_dir(&dbdir).unwrap();
        let file = dbdir.join("brain.db");
        assert!(stream(
            temp.path(),
            br#"{"version":"s:7","schema":0,"gardens":["a"],"model":"test","dimension":2}"#
                .as_slice(),
            Vec::new()
        )
        .is_err());
        assert!(!file.exists());
        let conn = Connection::open(file).unwrap();
        conn.execute_batch("
            CREATE TABLE semantic_vector_revision(singleton INTEGER, generation TEXT, revision INTEGER);
            INSERT INTO semantic_vector_revision VALUES (1,'s',7);
            CREATE TABLE semantic_chunks (garden_slug TEXT, page_rel_path TEXT, content_hash TEXT);
            CREATE INDEX idx_semantic_chunks_garden_page ON semantic_chunks(garden_slug,page_rel_path);
            CREATE INDEX idx_semantic_chunks_content_hash ON semantic_chunks(content_hash);
            INSERT INTO semantic_chunks(rowid,garden_slug,content_hash) VALUES
              (-17,'a','both'), (412,'b','both'), (800,'other','both'),
              (5,'a','wrong'), (6,'b','absent'), (7,'b','empty');
            CREATE TABLE semantic_embedding_cache(content_hash TEXT,model TEXT,vector_blob BLOB);
        ").unwrap();
        for (hash, model, vector) in [
            ("both", "test", vec![1.0, -1.0]),
            ("both", "other", vec![0.0, 1.0]),
            ("wrong", "test", vec![1.0]),
            ("empty", "test", vec![0.0, 0.0]),
        ] {
            conn.execute(
                "INSERT INTO semantic_embedding_cache VALUES (?,?,?)",
                params![hash, model, bytes(&vector)],
            )
            .unwrap();
        }
        let schema: i64 = conn
            .query_row("PRAGMA schema_version", [], |row| row.get(0))
            .unwrap();
        let request = json!({"version":"s:7","schema":schema,"gardens":["b","a"],"model":"test","dimension":2});
        let run = |req: &serde_json::Value| -> Result<Vec<u8>> {
            let mut result = Vec::new();
            stream(temp.path(), req.to_string().as_bytes(), &mut result)?;
            Ok(result)
        };
        let result = run(&request).unwrap();
        assert_eq!(&result[..8], b"BBV1\x02\0\0\0");
        assert_eq!(&result[68..], b"END1\x02\0\0\0");
        for (offset, id, index) in [(8, -17.0, 1), (38, 412.0, 0)] {
            let record = &result[offset..offset + 30];
            assert_eq!(f64::from_le_bytes(record[..8].try_into().unwrap()), id);
            assert_eq!(u32::from_le_bytes(record[8..12].try_into().unwrap()), index);
            assert_eq!(&record[28..], &[127, 129]);
        }
        for (field, value) in [
            ("schema", json!(schema + 1)),
            ("version", json!("s:6")),
            ("gardens", json!(["b", "b"])),
        ] {
            let mut bad = request.clone();
            bad[field] = value;
            assert!(run(&bad).is_err());
        }
        conn.execute(
            "INSERT INTO semantic_embedding_cache VALUES ('absent','test',NULL)",
            [],
        )
        .unwrap();
        assert!(run(&request).is_err());
    }
}
