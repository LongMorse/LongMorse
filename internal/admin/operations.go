package admin

// OperationName identifies a canonical administrative operation on Service.
type OperationName string

// Canonical operation names matching all exported Service methods.
const (
	OpCreateUser          OperationName = "user.create"
	OpListUsers           OperationName = "user.list"
	OpDisableUser         OperationName = "user.disable"
	OpEnableUser          OperationName = "user.enable"
	OpDeleteUser          OperationName = "user.delete"
	OpResetPassword       OperationName = "user.reset_password"
	OpSetUserEmail        OperationName = "user.set_email"
	OpAddGrant            OperationName = "grant.add"
	OpRevokeGrant         OperationName = "grant.revoke"
	OpListGrants          OperationName = "grant.list"
	OpListPlugins         OperationName = "plugin.list"
	OpPluginStatus        OperationName = "plugin.status"
	OpDeprovisionPlugin   OperationName = "plugin.deprovision"
	OpListCleanupOutbox   OperationName = "cleanup.list"
	OpFlushCleanupOutbox  OperationName = "cleanup.flush"
	OpListHoneypotBlocks  OperationName = "honeypot.list"
	OpClearHoneypotBlocks OperationName = "honeypot.clear"
)

// OperationSpec pairs an OperationName with its Service method and transport eligibility.
type OperationSpec struct {
	Name       OperationName
	MethodName string
	CLIOnly    bool
}

var canonicalOperations = []OperationSpec{
	{Name: OpCreateUser, MethodName: "CreateUser"},
	{Name: OpListUsers, MethodName: "ListUsers"},
	{Name: OpDisableUser, MethodName: "DisableUser"},
	{Name: OpEnableUser, MethodName: "EnableUser"},
	{Name: OpDeleteUser, MethodName: "DeleteUser"},
	{Name: OpResetPassword, MethodName: "ResetPassword"},
	{Name: OpSetUserEmail, MethodName: "SetUserEmail"},
	{Name: OpAddGrant, MethodName: "AddGrant"},
	{Name: OpRevokeGrant, MethodName: "RevokeGrant"},
	{Name: OpListGrants, MethodName: "ListGrants"},
	{Name: OpListPlugins, MethodName: "ListPlugins"},
	{Name: OpPluginStatus, MethodName: "PluginStatus"},
	{Name: OpDeprovisionPlugin, MethodName: "DeprovisionPlugin", CLIOnly: true},
	{Name: OpListCleanupOutbox, MethodName: "ListCleanupOutbox"},
	{Name: OpFlushCleanupOutbox, MethodName: "FlushCleanupOutbox"},
	{Name: OpListHoneypotBlocks, MethodName: "ListHoneypotBlocks"},
	{Name: OpClearHoneypotBlocks, MethodName: "ClearHoneypotBlocks"},
}

// AllOperations returns a copy of the canonical administrative operations registry.
func AllOperations() []OperationSpec {
	out := make([]OperationSpec, len(canonicalOperations))
	copy(out, canonicalOperations)
	return out
}
