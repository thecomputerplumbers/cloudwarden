CREATE TABLE `sm_oidc_trust` (
	`id` text PRIMARY KEY,
	`machine_account_id` text NOT NULL,
	`org_id` text NOT NULL,
	`name` text NOT NULL,
	`issuer` text NOT NULL,
	`audience` text NOT NULL,
	`subject_pattern` text NOT NULL,
	`claims_json` text,
	`encrypted_payload` text NOT NULL,
	`expires_at` integer,
	`last_used_at` integer,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_sm_oidc_trust_machine_account_id_sm_machine_account_id_fk` FOREIGN KEY (`machine_account_id`) REFERENCES `sm_machine_account`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_sm_oidc_trust_org_id_vault_organization_id_fk` FOREIGN KEY (`org_id`) REFERENCES `vault_organization`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `sm_oidc_trust_machine_idx` ON `sm_oidc_trust` (`machine_account_id`);