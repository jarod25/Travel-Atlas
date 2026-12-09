-- A portable restore inserts the original Leg selection before its RouteVersion.
-- Ordinary writes still check the same foreign key immediately.
ALTER TABLE legs ALTER CONSTRAINT legs_selected_version_same_leg_fk DEFERRABLE INITIALLY IMMEDIATE;
