package main

import (
	"testing"

	"github.com/LongMorse/LongMorse/internal/admin"
)

func TestCLIAdminParityWithServiceOperations(t *testing.T) {
	specs := admin.AllOperations()
	byOp := make(map[admin.OperationName][2]string, len(cliAdminOps))
	for cmd, op := range cliAdminOps {
		if _, dup := byOp[op]; dup {
			t.Fatalf("duplicate CLI mapping for operation %q", op)
		}
		byOp[op] = cmd
	}

	expected := make(map[admin.OperationName]bool, len(specs))
	for _, spec := range specs {
		expected[spec.Name] = true
		if _, ok := byOp[spec.Name]; !ok {
			t.Fatalf("admin operation %q has no CLI command in cliAdminOps", spec.Name)
		}
	}

	for cmd, op := range cliAdminOps {
		if !expected[op] {
			t.Fatalf("cliAdminOps[%v] references unknown operation %q", cmd, op)
		}
	}
}
