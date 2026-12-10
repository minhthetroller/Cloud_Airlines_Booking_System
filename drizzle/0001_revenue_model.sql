CREATE TABLE "bucket_templates" (
	"cabin_code" varchar(3) NOT NULL,
	"bucket_code" varchar(2) NOT NULL,
	"rank" smallint NOT NULL,
	"fare_ratio" numeric(6, 3) NOT NULL,
	"threshold_share" numeric(6, 3) NOT NULL,
	"min_days_out" smallint NOT NULL,
	CONSTRAINT "bucket_templates_cabin_code_bucket_code_pk" PRIMARY KEY("cabin_code","bucket_code")
);
--> statement-breakpoint
CREATE TABLE "cabins" (
	"cabin_code" varchar(3) PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"rank" smallint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "current_ladders" (
	"flight_id" integer NOT NULL,
	"cabin_code" varchar(3) NOT NULL,
	"ladder_id" integer NOT NULL,
	"version" integer NOT NULL,
	"content_hash" text NOT NULL,
	"computed_at" timestamp with time zone NOT NULL,
	"cache_synced" boolean DEFAULT false NOT NULL,
	CONSTRAINT "current_ladders_flight_id_cabin_code_pk" PRIMARY KEY("flight_id","cabin_code")
);
--> statement-breakpoint
CREATE TABLE "demand_events" (
	"event_id" serial PRIMARY KEY NOT NULL,
	"event_key" text NOT NULL,
	"name" text NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"pre_days" smallint NOT NULL,
	"post_days" smallint NOT NULL,
	"profile_mults" jsonb NOT NULL,
	"cheap_cut_n" smallint DEFAULT 0 NOT NULL,
	"source" text NOT NULL,
	"priority" smallint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dow_multipliers" (
	"dow" smallint PRIMARY KEY NOT NULL,
	"multiplier" numeric(6, 3) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fare_caps" (
	"cabin_code" varchar(3) NOT NULL,
	"min_km" integer NOT NULL,
	"max_km" integer,
	"max_fare" numeric(14, 2) NOT NULL,
	CONSTRAINT "fare_caps_cabin_code_min_km_pk" PRIMARY KEY("cabin_code","min_km")
);
--> statement-breakpoint
CREATE TABLE "fare_families" (
	"family_code" varchar(8) PRIMARY KEY NOT NULL,
	"cabin_code" varchar(3) NOT NULL,
	"name" text NOT NULL,
	"price_uplift" numeric(6, 3) NOT NULL,
	"legacy_classid" integer
);
--> statement-breakpoint
CREATE TABLE "fare_ladders" (
	"ladder_id" serial PRIMARY KEY NOT NULL,
	"flight_id" integer NOT NULL,
	"cabin_code" varchar(3) NOT NULL,
	"version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reason" text NOT NULL,
	"content_hash" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"inputs" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pricing_dirty" (
	"flight_id" integer PRIMARY KEY NOT NULL,
	"marked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pricing_params" (
	"key" text PRIMARY KEY NOT NULL,
	"value" numeric(12, 4) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "route_fares" (
	"route_id" integer NOT NULL,
	"cabin_code" varchar(3) NOT NULL,
	"base_fare" numeric(14, 2) NOT NULL,
	CONSTRAINT "route_fares_route_id_cabin_code_pk" PRIMARY KEY("route_id","cabin_code")
);
--> statement-breakpoint
CREATE TABLE "routes" (
	"route_id" serial PRIMARY KEY NOT NULL,
	"origin" varchar(3) NOT NULL,
	"dest" varchar(3) NOT NULL,
	"distance_km" integer NOT NULL,
	"holiday_profile" text NOT NULL,
	"is_outbound" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tod_multipliers" (
	"start_hour" smallint PRIMARY KEY NOT NULL,
	"end_hour" smallint NOT NULL,
	"multiplier" numeric(6, 3) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "flights" ADD COLUMN "dep_date" date;--> statement-breakpoint
ALTER TABLE "flights" ADD COLUMN "airplanetypeid" integer;--> statement-breakpoint
ALTER TABLE "ticketclasses" ADD COLUMN "cabin_code" varchar(3);--> statement-breakpoint
ALTER TABLE "ticketclasses" ADD COLUMN "family_code" varchar(8);--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "cabin_code" varchar(3);--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "family_code" varchar(8);--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "bucket_code" varchar(2);--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "ladder_id" integer;--> statement-breakpoint
ALTER TABLE "bucket_templates" ADD CONSTRAINT "bucket_templates_cabin_code_cabins_cabin_code_fk" FOREIGN KEY ("cabin_code") REFERENCES "public"."cabins"("cabin_code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "current_ladders" ADD CONSTRAINT "current_ladders_flight_id_flights_flightid_fk" FOREIGN KEY ("flight_id") REFERENCES "public"."flights"("flightid") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "current_ladders" ADD CONSTRAINT "current_ladders_ladder_id_fare_ladders_ladder_id_fk" FOREIGN KEY ("ladder_id") REFERENCES "public"."fare_ladders"("ladder_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fare_caps" ADD CONSTRAINT "fare_caps_cabin_code_cabins_cabin_code_fk" FOREIGN KEY ("cabin_code") REFERENCES "public"."cabins"("cabin_code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fare_families" ADD CONSTRAINT "fare_families_cabin_code_cabins_cabin_code_fk" FOREIGN KEY ("cabin_code") REFERENCES "public"."cabins"("cabin_code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fare_ladders" ADD CONSTRAINT "fare_ladders_flight_id_flights_flightid_fk" FOREIGN KEY ("flight_id") REFERENCES "public"."flights"("flightid") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_fares" ADD CONSTRAINT "route_fares_route_id_routes_route_id_fk" FOREIGN KEY ("route_id") REFERENCES "public"."routes"("route_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_fares" ADD CONSTRAINT "route_fares_cabin_code_cabins_cabin_code_fk" FOREIGN KEY ("cabin_code") REFERENCES "public"."cabins"("cabin_code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routes" ADD CONSTRAINT "routes_origin_airports_airportcode_fk" FOREIGN KEY ("origin") REFERENCES "public"."airports"("airportcode") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routes" ADD CONSTRAINT "routes_dest_airports_airportcode_fk" FOREIGN KEY ("dest") REFERENCES "public"."airports"("airportcode") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "current_ladders_unsynced_idx" ON "current_ladders" USING btree ("flight_id") WHERE not "current_ladders"."cache_synced";--> statement-breakpoint
CREATE UNIQUE INDEX "demand_events_key_uq" ON "demand_events" USING btree ("event_key");--> statement-breakpoint
CREATE INDEX "demand_events_dates_idx" ON "demand_events" USING btree ("start_date","end_date");--> statement-breakpoint
CREATE UNIQUE INDEX "fare_ladders_flight_cabin_version_uq" ON "fare_ladders" USING btree ("flight_id","cabin_code","version");--> statement-breakpoint
CREATE INDEX "fare_ladders_created_idx" ON "fare_ladders" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "routes_origin_dest_uq" ON "routes" USING btree ("origin","dest");--> statement-breakpoint
ALTER TABLE "flights" ADD CONSTRAINT "flights_airplanetypeid_airplanetypes_airplanetypeid_fk" FOREIGN KEY ("airplanetypeid") REFERENCES "public"."airplanetypes"("airplanetypeid") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "flights_number_date_uq" ON "flights" USING btree ("flightnumber","dep_date");--> statement-breakpoint
CREATE INDEX "flights_dep_date_idx" ON "flights" USING btree ("dep_date");--> statement-breakpoint
CREATE INDEX "tickets_flight_cabin_live_idx" ON "tickets" USING btree ("flightid","cabin_code") WHERE "tickets"."status" <> 'Cancelled';