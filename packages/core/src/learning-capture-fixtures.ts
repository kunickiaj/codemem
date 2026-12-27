/** Removes what the step for checking who wrote a memory adds. */
export const rewindMemoryAuthor = `
	DROP TRIGGER sent_memory_persons_forget;
	DROP TABLE sent_memory_persons;
	DROP TRIGGER received_memory_evidence_end;
	DROP TRIGGER received_memory_evidence_end_replaced;
	DROP TRIGGER received_memory_evidence_end_new_placement;
	DROP TRIGGER received_memory_evidence_end_other_placement;
	DROP TRIGGER received_memory_evidence_end_placement;
	DROP TRIGGER own_device_grants_end_new_pairing;
	DROP TRIGGER own_device_grants_end_new_assignment;
	DROP TRIGGER received_memory_evidence_forget;
	DROP TRIGGER own_device_grants_end_unassigned;
	DROP TRIGGER own_device_grants_end_assignment;
	DROP TRIGGER own_device_grants_end_unpaired;
	DROP TRIGGER own_device_grants_end_pairing;
	DROP TABLE memory_author_keys;
	DROP TABLE own_device_grants;
	DROP TABLE received_memory_evidence;
	DROP TABLE refused_memory_text;
	DROP TABLE authorship_recovery;
`;

/**
 * Removes what schema steps 35 to 48 add, except for steps 43 and 47, which can run again over
 * their own tables. The caller drops the steps from the ledger.
 */
export const rewindCopyWrites = `
	DROP TABLE memory_writer_statements;
	DROP TRIGGER memory_writer_statements_copy_gone;
	DROP TRIGGER memory_writer_statements_version_changed;
	${rewindMemoryAuthor}
	DROP TABLE space_read_denials;
	DROP TRIGGER memory_copy_placements_end;
	DROP TRIGGER memory_copy_placements_forget;
	DROP TABLE memory_copy_placements;
	DROP TRIGGER memory_number_removed;
	DROP TABLE memory_highest_removed;
	DROP TRIGGER memory_copy_revision_changed;
	DROP TRIGGER memory_copy_revision_recorded;
	DROP TRIGGER memory_copy_revision_linked;
	DROP TRIGGER memory_copy_prompt_linked;
	DROP TABLE memory_copy_foreign_writes;
`;

export const rewindCorrections = `
	DELETE FROM schema_migrations WHERE id >= 32;
	${rewindCopyWrites}
	DROP TRIGGER clear_memory_corrections;
	DROP TRIGGER erase_memory_corrections;
	DROP TABLE local_memory_corrections;
	DELETE FROM schema_migrations WHERE id = 31;
	DROP TABLE project_space_refiles;
	DELETE FROM schema_migrations WHERE id = 30;
	ALTER TABLE raw_event_sessions DROP COLUMN project_name_source;
	DELETE FROM schema_migrations WHERE id = 29;
	DROP TABLE project_space_cache_state;
	DROP TABLE project_space_removals;
	DROP TABLE project_space_records;
	DROP TRIGGER local_training_changed_source;
	DROP TRIGGER local_training_forget_source;
	DROP TRIGGER local_training_forget_attempt;
	DROP TABLE local_training_feedback;
	DROP TABLE local_training_sources;
	DROP TABLE local_training_attempts;
	DROP TABLE local_training_preference;
	DELETE FROM schema_migrations WHERE id IN (26,27,28);
	DELETE FROM schema_migrations WHERE id = 25;
	DROP TABLE local_learning_budget;
	DELETE FROM schema_migrations WHERE id = 24;
	DELETE FROM schema_migrations WHERE id = 23;
	DROP TRIGGER project_learning_purge_comparison_feedback;
	DROP TABLE project_learning_comparison_feedback;
	DELETE FROM schema_migrations WHERE id = 22;
	DELETE FROM schema_migrations WHERE id = 21;
	DELETE FROM schema_migrations WHERE id = 20;
	DELETE FROM schema_migrations WHERE id = 19;
	DROP TRIGGER local_learning_limit_waiting;
	DELETE FROM schema_migrations WHERE id = 18;
	DROP TRIGGER local_learning_reset_rechecks;
	DROP TRIGGER local_learning_drop_recheck;
	DROP TRIGGER local_learning_recheck_edit;
	DROP TRIGGER local_learning_repository_arrived;
	DROP TABLE local_learning_rechecks;
	DELETE FROM schema_migrations WHERE id = 17;
	DROP TRIGGER local_learning_reset_discovery;
	DROP TRIGGER local_learning_drop_pending;
	DROP TABLE local_learning_pending;
	DROP TABLE local_learning_discovery;
	DELETE FROM schema_migrations WHERE id = 16;
	DROP TRIGGER project_learning_erase_comparisons;
	DROP TRIGGER project_learning_invalidate_comparisons;
	DROP TABLE project_learning_comparisons;
	DELETE FROM schema_migrations WHERE id = 15;
	DROP TRIGGER project_learning_purge_judgments;
	DROP TRIGGER project_learning_purge_feedback;
	DROP TABLE project_learning_feedback;
	DROP TABLE project_learning_judgments;
	DELETE FROM schema_migrations WHERE id = 14;
	DROP TRIGGER project_learning_purge_standing_intent;
	DROP TABLE project_learning_standing_intent;
	DELETE FROM schema_migrations WHERE id = 13;
	DROP TABLE local_adaptive_learning;
	DELETE FROM schema_migrations WHERE id = 12;
	DROP TABLE project_learning_digest_members;
	DELETE FROM schema_migrations WHERE id = 11;
	DROP TRIGGER project_learning_purge_replacement;
	DROP TABLE project_learning_replacements;
	DELETE FROM schema_migrations WHERE id = 10;
	DROP TRIGGER project_learning_change_correction_source;
	DROP TRIGGER project_learning_erase_corrections;
	DROP TRIGGER project_learning_invalidate_corrections;
	DROP TABLE project_learning_corrections;
	DELETE FROM schema_migrations WHERE id = 9;
`;

// Reconstruct the migration 2 insert check before replaying upgrades on disposable stores.
export const rewindCaptureCheck = `
	${rewindCorrections}
	DROP TRIGGER project_learning_begin_capture;
	DROP TRIGGER project_learning_dirty_capture;
	DROP TRIGGER project_learning_move_capture;
	DROP TRIGGER project_learning_guard_memory_insert;
	DROP TABLE project_learning_capture_check;
	CREATE TRIGGER project_learning_guard_memory_insert AFTER INSERT ON memory_items
	WHEN EXISTS (SELECT 1 FROM learning_source_refs LEFT JOIN memory_items ON memory_items.id = memory_id
		WHERE memory_items.id IS NULL OR memory_id = NEW.id)
	BEGIN SELECT RAISE(ABORT, 'learning_source_replacement'); END;
`;
