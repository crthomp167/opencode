import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261229060131_project_folders",
  statements: ["ALTER TABLE `project` ADD `folders` text DEFAULT '[]' NOT NULL;"],
}

export default migration
