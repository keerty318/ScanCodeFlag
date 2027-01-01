package payments

import (
	"os"

	ld "github.com/launchdarkly/go-server-sdk/v7"
	"github.com/launchdarkly/go-sdk-common/v3/ldcontext"
)

const EnableRefundsV2 = true

type Service struct {
	ld *ld.LDClient
}

func (s *Service) Refund(ctx ldcontext.Context, amount int) error {
	useV2, _ := s.ld.BoolVariation("payments.refunds-v2", ctx, false)
	if useV2 {
		return s.refundV2(amount)
	}
	return nil
}

func (s *Service) refundV2(amount int) error {
	if IsFeatureEnabled("payments.partial-refunds") && amount > 0 {
		return nil
	}
	return nil
}

func Webhooks() bool {
	// IsFeatureEnabled("commented-go-flag")
	raw := `IsFeatureEnabled("raw-string-flag")`
	_ = raw
	return os.Getenv("FEATURE_WEBHOOKS_V2") == "true"
}
