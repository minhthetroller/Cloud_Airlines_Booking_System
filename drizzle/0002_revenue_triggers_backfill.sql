-- Legacy class -> revenue model mapping
UPDATE ticketclasses SET cabin_code = m.cabin, family_code = m.family
FROM (VALUES (1, 'ECO', 'SAVER'), (2, 'ECO', 'FLEX'), (3, 'PRE', 'PRE'), (4, 'BUS', 'BUS'), (5, 'FIR', 'FIR')) AS m(classid, cabin, family)
WHERE ticketclasses.classid = m.classid AND ticketclasses.cabin_code IS NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION legacy_class_cabin(p_classid integer) RETURNS varchar LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_classid WHEN 1 THEN 'ECO' WHEN 2 THEN 'ECO' WHEN 3 THEN 'PRE' WHEN 4 THEN 'BUS' WHEN 5 THEN 'FIR' END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION legacy_class_family(p_classid integer) RETURNS varchar LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_classid WHEN 1 THEN 'SAVER' WHEN 2 THEN 'FLEX' WHEN 3 THEN 'PRE' WHEN 4 THEN 'BUS' WHEN 5 THEN 'FIR' END
$$;
--> statement-breakpoint
-- Flights: local departure date and aircraft type are derived until the materializer writes them
CREATE OR REPLACE FUNCTION flights_fill_derived() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.dep_date := NEW.departuredatetime::date;
  IF NEW.airplanetypeid IS NULL OR TG_OP = 'UPDATE' THEN
    SELECT a.airplanetypeid INTO NEW.airplanetypeid FROM airplanes a WHERE a.airplaneid = NEW.airplaneid;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER flights_fill_derived BEFORE INSERT OR UPDATE OF departuredatetime, airplaneid ON flights
FOR EACH ROW EXECUTE FUNCTION flights_fill_derived();
--> statement-breakpoint
UPDATE flights f SET dep_date = f.departuredatetime::date, airplanetypeid = a.airplanetypeid
FROM airplanes a WHERE a.airplaneid = f.airplaneid AND (f.dep_date IS NULL OR f.airplanetypeid IS NULL);
--> statement-breakpoint
-- Tickets: cabin and family follow the legacy class when the writer does not set them
CREATE OR REPLACE FUNCTION tickets_fill_cabin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.cabin_code := coalesce(NEW.cabin_code, legacy_class_cabin(NEW.classid));
  NEW.family_code := coalesce(NEW.family_code, legacy_class_family(NEW.classid));
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER tickets_fill_cabin BEFORE INSERT ON tickets
FOR EACH ROW EXECUTE FUNCTION tickets_fill_cabin();
--> statement-breakpoint
UPDATE tickets SET cabin_code = legacy_class_cabin(classid), family_code = legacy_class_family(classid)
WHERE cabin_code IS NULL;
--> statement-breakpoint
-- Any change in sales marks the flight for incremental repricing by the worker
CREATE OR REPLACE FUNCTION tickets_mark_pricing_dirty() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO pricing_dirty (flight_id) VALUES (NEW.flightid) ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER tickets_mark_pricing_dirty AFTER INSERT OR UPDATE OF status ON tickets
FOR EACH ROW EXECUTE FUNCTION tickets_mark_pricing_dirty();
