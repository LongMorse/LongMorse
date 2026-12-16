package httpapi

import (
	"testing"

	"github.com/LongMorse/LongMorse/internal/admin"
)

func TestHTTPAdminParityWithServiceOperations(t *testing.T) {
	srv := &Server{}
	routes := srv.adminAPIRoutes()

	routesByOp := make(map[admin.OperationName][]string, len(routes))
	patternSeen := make(map[string]bool, len(routes))
	for _, rt := range routes {
		if patternSeen[rt.pattern] {
			t.Fatalf("duplicate admin HTTP route pattern %q", rt.pattern)
		}
		patternSeen[rt.pattern] = true
		routesByOp[rt.op] = append(routesByOp[rt.op], rt.pattern)
	}

	specs := admin.AllOperations()
	known := make(map[admin.OperationName]admin.OperationSpec, len(specs))
	for _, spec := range specs {
		known[spec.Name] = spec
		patterns := routesByOp[spec.Name]
		if spec.CLIOnly {
			if len(patterns) > 0 {
				t.Fatalf("CLIOnly operation %q unexpectedly exposed on HTTP routes %v", spec.Name, patterns)
			}
			continue
		}
		if len(patterns) == 0 {
			t.Fatalf("non-CLIOnly operation %q missing from HTTP /admin/api/* routes", spec.Name)
		}
	}

	for op := range routesByOp {
		if _, ok := known[op]; !ok {
			t.Fatalf("HTTP admin route references unknown operation %q", op)
		}
	}
}
