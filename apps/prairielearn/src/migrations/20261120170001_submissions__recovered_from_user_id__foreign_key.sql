SET
  LOCAL lock_timeout = '5s';

ALTER TABLE submissions
ADD CONSTRAINT submissions_recovered_from_user_id_fkey FOREIGN KEY (recovered_from_user_id) REFERENCES users (id) ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
