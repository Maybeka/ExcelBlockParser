import React from 'react'
import ReactDOM from 'react-dom/client'
import { unstableSetRender } from 'antd'
import { App } from './App'
import PreviewApp from './PreviewApp'
import './global.css'

// Ant Design 5's detached roots otherwise fall back to the removed ReactDOM.render.
const detachedRoots = new WeakMap<Element | DocumentFragment, ReturnType<typeof ReactDOM.createRoot>>()
unstableSetRender((node, container) => {
  let root = detachedRoots.get(container)
  if (!root) {
    root = ReactDOM.createRoot(container)
    detachedRoots.set(container, root)
  }
  root.render(node)
  return async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
    root.unmount()
    detachedRoots.delete(container)
  }
})

function isPreviewMode(): boolean {
  const params = new URLSearchParams(window.location.search)
  if (params.get('preview') === 'true') return true
  if (window.location.hash.startsWith('#/preview')) return true
  return false
}

const RootComponent = isPreviewMode() ? PreviewApp : App

ReactDOM.createRoot(document.getElementById('root')!).render(<RootComponent />)
