// Package web embeds compiled static client core assets from web/dist/.
package web

import "embed"

// DistFS embeds all files under web/dist/ for serving by server core.
//
//go:embed all:dist
var DistFS embed.FS
