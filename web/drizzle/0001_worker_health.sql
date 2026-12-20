CREATE TABLE `worker_health` (
	`id` integer PRIMARY KEY NOT NULL,
	`observed_at` integer NOT NULL,
	`blocked` integer NOT NULL,
	`live_games` integer NOT NULL
);
