import { booleanConfigurationDetector, environmentVariableDetector } from "@/domain/detection/detectors/config";
import { createCustomPatternDetector, type CustomPatternConfig } from "@/domain/detection/detectors/custom";
import { genericRegexDetector } from "@/domain/detection/detectors/generic";
import {
  configCatDetector,
  firebaseRemoteConfigDetector,
  launchDarklyDetector,
  splitDetector,
  unleashDetector,
} from "@/domain/detection/detectors/providers";
import type { FeatureFlagDetector, Language, PreparedFile } from "@/domain/detection/types";

/**
 * Named detector classes (one per strategy). Each delegates to a declarative
 * pattern set so the rules stay readable and individually testable.
 */
abstract class DelegatingDetector implements FeatureFlagDetector {
  constructor(private readonly inner: FeatureFlagDetector) {}
  get id() {
    return this.inner.id;
  }
  get name() {
    return this.inner.name;
  }
  get languages(): readonly Language[] | "all" {
    return this.inner.languages;
  }
  detect(file: PreparedFile) {
    return this.inner.detect(file);
  }
}

export class GenericRegexDetector extends DelegatingDetector {
  constructor() {
    super(genericRegexDetector);
  }
}
export class LaunchDarklyDetector extends DelegatingDetector {
  constructor() {
    super(launchDarklyDetector);
  }
}
export class UnleashDetector extends DelegatingDetector {
  constructor() {
    super(unleashDetector);
  }
}
export class FirebaseRemoteConfigDetector extends DelegatingDetector {
  constructor() {
    super(firebaseRemoteConfigDetector);
  }
}
export class ConfigCatDetector extends DelegatingDetector {
  constructor() {
    super(configCatDetector);
  }
}
export class SplitDetector extends DelegatingDetector {
  constructor() {
    super(splitDetector);
  }
}
export class EnvironmentVariableDetector extends DelegatingDetector {
  constructor() {
    super(environmentVariableDetector);
  }
}
export class BooleanConfigurationDetector extends DelegatingDetector {
  constructor() {
    super(booleanConfigurationDetector);
  }
}
export class CustomPatternDetector extends DelegatingDetector {
  constructor(config: CustomPatternConfig) {
    super(createCustomPatternDetector(config));
  }
}

/** Provider-specific detectors win ties over generic heuristics. */
export const DETECTOR_PRIORITY: Record<string, number> = {
  launchdarkly: 5,
  unleash: 5,
  "firebase-remote-config": 5,
  configcat: 5,
  split: 5,
  custom: 4,
  env: 3,
  generic: 2,
  "boolean-config": 1,
};

export function defaultDetectors(custom?: CustomPatternConfig): FeatureFlagDetector[] {
  const detectors: FeatureFlagDetector[] = [
    new LaunchDarklyDetector(),
    new UnleashDetector(),
    new FirebaseRemoteConfigDetector(),
    new ConfigCatDetector(),
    new SplitDetector(),
    new EnvironmentVariableDetector(),
    new GenericRegexDetector(),
    new BooleanConfigurationDetector(),
  ];
  if (custom && ((custom.functionNames?.length ?? 0) > 0 || (custom.patterns?.length ?? 0) > 0)) {
    detectors.push(new CustomPatternDetector(custom));
  }
  return detectors;
}

export { CustomPatternError, validateCustomPattern, type CustomPattern, type CustomPatternConfig } from "@/domain/detection/detectors/custom";
