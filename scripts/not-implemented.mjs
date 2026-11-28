// Placeholder for root scripts whose implementation is owned by a later work package.
// Exits non-zero so that nothing reports success for work that does not exist yet.
const name = process.argv[2] ?? "unknown";
console.error(`NOT_IMPLEMENTED: ${name} (see docs/handoffs for the owning work package)`);
process.exit(1);
