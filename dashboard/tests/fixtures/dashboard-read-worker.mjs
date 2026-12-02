process.on("disconnect", () => process.exit(0));
process.on("message", job => {
  if (job.mode === "exit") process.exit(1);
  if (job.mode === "disconnect") { process.disconnect(); return; }
  if (job.mode === "wait") return;
  process.send({ result: job.value });
});
