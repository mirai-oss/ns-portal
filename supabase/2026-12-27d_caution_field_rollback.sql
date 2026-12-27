update crs_scheduled_changes set changes = changes - 'COURSE_CAUTION', expected = expected - 'COURSE_CAUTION' where id = '36d68317-ff77-480d-8488-fd781e140b47' and queued_at is null;
