CREATE INDEX `vault_collection_org_idx` ON `vault_collection` (`org_id`);--> statement-breakpoint
CREATE INDEX `vault_collection_member_membership_idx` ON `vault_collection_member` (`membership_id`);--> statement-breakpoint
CREATE INDEX `vault_membership_user_idx` ON `vault_membership` (`user_id`);--> statement-breakpoint
CREATE INDEX `vault_org_cipher_org_idx` ON `vault_org_cipher` (`org_id`);