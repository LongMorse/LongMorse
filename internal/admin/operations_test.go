package admin_test

import (
	"reflect"
	"testing"

	"github.com/LongMorse/LongMorse/internal/admin"
)

func TestCanonicalOperationsMatchServiceMethods(t *testing.T) {
	specs := admin.AllOperations()
	serviceType := reflect.TypeFor[*admin.Service]()

	methodSeen := make(map[string]bool, len(specs))
	opSeen := make(map[admin.OperationName]bool, len(specs))
	cliOnlyOps := make([]admin.OperationName, 0, 1)

	for _, spec := range specs {
		if spec.Name == "" || spec.MethodName == "" {
			t.Fatalf("operation spec has empty field: %+v", spec)
		}
		if opSeen[spec.Name] {
			t.Fatalf("duplicate OperationName %q", spec.Name)
		}
		opSeen[spec.Name] = true
		if methodSeen[spec.MethodName] {
			t.Fatalf("duplicate MethodName %q", spec.MethodName)
		}
		methodSeen[spec.MethodName] = true
		if _, ok := serviceType.MethodByName(spec.MethodName); !ok {
			t.Fatalf("MethodName %q not exported on *admin.Service", spec.MethodName)
		}
		if spec.CLIOnly {
			cliOnlyOps = append(cliOnlyOps, spec.Name)
		}
	}

	for i := range serviceType.NumMethod() {
		m := serviceType.Method(i)
		if !methodSeen[m.Name] {
			t.Fatalf("exported *admin.Service method %q missing from admin.AllOperations()", m.Name)
		}
	}

	if len(cliOnlyOps) != 1 || cliOnlyOps[0] != admin.OpDeprovisionPlugin {
		t.Fatalf("CLIOnly operations = %v, want [%s]", cliOnlyOps, admin.OpDeprovisionPlugin)
	}
}
