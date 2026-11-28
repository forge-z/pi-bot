import type { Store } from "./store.js";

export function migrateDurableTaskModel(store: Store) {
  store.savepoint("durable_task_model_migration", () => {
    const columns = new Set(
      store
        .all<{ name: string }>("PRAGMA table_info(durable_tasks)")
        .map(({ name }) => name),
    );
    // The model and effort stay null for existing rows until an attempt uses them.
    // Keep explicit choices across retries, even when a fallback produced the artifact.
    for (const [name, definition] of Object.entries({
      model: "TEXT",
      effort: "TEXT",
      modelOverride: "TEXT",
      effortOverride: "TEXT",
    }))
      if (!columns.has(name))
        store.db.exec(
          `ALTER TABLE durable_tasks ADD COLUMN ${name} ${definition}`,
        );
  });
}
