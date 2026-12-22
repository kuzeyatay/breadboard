//! Diagnostic only. Receive the same dense matrix as the TypeScript scorer.
//! Timing deliberately excludes IPC, SQLite, ranking, startup and loading.
use std::hint::black_box;
use std::io::{self, Read, Write};
use std::time::Instant;

fn main() -> io::Result<()> {
    let mut buffer = Vec::new();
    io::stdin().read_to_end(&mut buffer)?;
    let width = u32::from_le_bytes(buffer[..4].try_into().unwrap()) as usize;
    let (query, data) = buffer[4..].split_at(width * 8);
    let query: Vec<f64> = query.chunks_exact(8)
        .map(|x| f64::from_le_bytes(x.try_into().unwrap())).collect();
    let data: Vec<f32> = data.chunks_exact(4)
        .map(|x| f32::from_le_bytes(x.try_into().unwrap())).collect();
    assert_eq!(data.len() % width, 0);
    let mut scores = vec![0.0; data.len() / width];
    let mut times = Vec::new();
    for i in 0..15 {
        let start = Instant::now();
        let probe = black_box(&query);
        let norm = probe.iter().map(|x| x * x).sum::<f64>().sqrt();
        for (row, score) in black_box(&data).chunks_exact(width).zip(&mut scores) {
            let (mut dot, mut squared) = (0.0, 0.0);
            for (a, &b) in probe.iter().zip(row) {
                let b = f64::from(b);
                dot += a * b;
                squared += b * b;
            }
            *score = if norm == 0.0 || squared == 0.0 { 0.0 } else { dot / (norm * squared.sqrt()) };
        }
        black_box(&scores);
        if i >= 4 { times.push(start.elapsed()); }
    }
    times.sort();
    let mut out = io::BufWriter::new(io::stdout().lock());
    out.write_all(&(times[times.len()/2].as_secs_f64() * 1000.0).to_le_bytes())?;
    for score in scores { out.write_all(&score.to_le_bytes())?; }
    out.flush()
}
