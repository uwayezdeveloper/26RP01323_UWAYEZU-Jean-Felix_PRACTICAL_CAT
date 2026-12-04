CREATE TABLE IF NOT EXISTS users (
  id CHAR(36) NOT NULL PRIMARY KEY,
  full_name VARCHAR(120) NOT NULL,
  email VARCHAR(254) NOT NULL,
  phone VARCHAR(20) NOT NULL,
  district VARCHAR(80) NOT NULL,
  password_hash VARCHAR(160) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_users_email (email)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS user_sessions (
  token_hash CHAR(64) NOT NULL PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_user_sessions_expiry (expires_at),
  CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS vets (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  district VARCHAR(80) NOT NULL,
  phone VARCHAR(20) NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_vets_phone (phone),
  INDEX idx_vets_district_active (district, active)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS requests (
  id CHAR(36) NOT NULL PRIMARY KEY,
  client_id CHAR(36) NULL,
  user_id CHAR(36) NULL,
  farmer_name VARCHAR(120) NOT NULL,
  phone VARCHAR(20) NOT NULL,
  district VARCHAR(80) NOT NULL,
  animal_type VARCHAR(40) NOT NULL,
  symptoms VARCHAR(2000) NOT NULL,
  urgency ENUM('low', 'normal', 'high', 'emergency') NOT NULL,
  status ENUM('assigned', 'in_progress', 'resolved', 'cancelled') NOT NULL DEFAULT 'assigned',
  assigned_vet_id BIGINT UNSIGNED NULL,
  vet_advice VARCHAR(2000) NULL,
  received_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_requests_client_id (client_id),
  INDEX idx_requests_district_status (district, status),
  INDEX idx_requests_vet_status (assigned_vet_id, status),
  INDEX idx_requests_user_received (user_id, received_at),
  CONSTRAINT fk_requests_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_requests_vet FOREIGN KEY (assigned_vet_id) REFERENCES vets(id)
) ENGINE=InnoDB;
